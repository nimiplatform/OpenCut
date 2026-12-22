import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import type {
	NimiAppScope,
	NimiAppSessionSnapshot,
} from "@nimiplatform/app-shell";
import { EditorCore } from "@/core";
import { SaveManager } from "@/core/managers/save-manager";
import { ensureGuestEntryProject } from "@/nimi/guest-sample";
import { copyGuestProjectToNimiScope } from "@/nimi/guest-project-transfer";
import { NimiShellProvider, type NimiShellState } from "@/nimi/shell-context";
import {
	GUEST_SAMPLE_PROJECT_ID,
	GUEST_WORKSPACE_KEY,
	OpenCutWorkspaceGate,
	clearActiveGuestEdit,
	isGuestProjectId,
	readStoredActiveGuestEdit,
	rememberActiveGuestEdit,
	resetEditorWorkspace,
	syncEditorWorkspaceTarget,
	teardownActiveEditorCore,
	useOpenCutWorkspace,
	type OpenCutWorkspaceContextValue,
} from "@/nimi/workspace-scope";
import {
	NimiStorageAbortedError,
	StorageService,
	storageService,
} from "@/services/storage/service";
import { transcribeTimeline } from "@/services/transcription/service";
import { insertCaptionChunksAsTextTrack } from "@/subtitles/insert";
import type { TextElement } from "@/timeline";
import {
	createMockNimiScope,
	makeSampleProject,
} from "./mock-nimi-storage";

function makeSnapshot(
	identity: NimiAppSessionSnapshot["identity"],
	scope: NimiAppScope | null,
): NimiAppSessionSnapshot {
	return {
		identity,
		runtime: scope
			? { status: "connected", scope }
			: { status: "disconnected" },
		busy: "none",
		issue: null,
		pendingRevocation: false,
		revoked: false,
		webView: null,
		view: scope ? { viewKey: scope.viewKey, scope } : null,
	};
}

function makeShellState(
	snapshot: NimiAppSessionSnapshot,
	scope: NimiAppScope | null,
): NimiShellState {
	return {
		shell: null,
		scope,
		snapshot,
	};
}

function makeMockWindow(initialHash = "#/", initialSearch = "") {
	const sessionMap = new Map<string, string>();
	const location = {
		pathname: "/",
		search: initialSearch,
		hash: initialHash,
	};
	const history = {
		replaceState(_state: unknown, _title: string, url?: string | URL | null) {
			if (typeof url === "string") {
				const hashIndex = url.indexOf("#");
				location.hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
			}
		},
	};
	const sessionStorage = {
		getItem: (key: string) => sessionMap.get(key) ?? null,
		setItem: (key: string, value: string) => {
			sessionMap.set(key, String(value));
		},
		removeItem: (key: string) => {
			sessionMap.delete(key);
		},
		clear: () => {
			sessionMap.clear();
		},
	};
	class MockAudioContext {
		async decodeAudioData() {
			const data = new Float32Array(1600);
			data.fill(0.1);
			return {
				numberOfChannels: 1,
				sampleRate: 16000,
				getChannelData: () => data,
			};
		}
		async close() {}
	}
	return {
		location,
		history,
		sessionStorage,
		AudioContext: MockAudioContext,
	};
}

describe("OpenCut workspace scope transitions & EditorCore singleton isolation", () => {
	const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
		globalThis,
		"window",
	);
	const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const originalCreateObjectURL = URL.createObjectURL;
	const originalRevokeObjectURL = URL.revokeObjectURL;

	const installMockMeasurementDocument = () => {
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: {
				createElement: (tag: string) =>
					tag === "canvas"
						? {
								width: 0,
								height: 0,
								getContext: () => ({
									font: "",
									measureText: (text: string) => ({
										width: text.length * 10,
										actualBoundingBoxAscent: 12,
										actualBoundingBoxDescent: 4,
									}),
								}),
							}
						: {},
			},
		});
	};

	afterEach(async () => {
		if (storageService.isGuestMode()) {
			await storageService.deleteProjectMedia({
				projectId: GUEST_SAMPLE_PROJECT_ID,
			});
			await storageService.clearAllData();
		}
		clearActiveGuestEdit();
		resetEditorWorkspace();
		if (originalWindowDescriptor) {
			Object.defineProperty(globalThis, "window", originalWindowDescriptor);
		} else {
			Reflect.deleteProperty(globalThis, "window");
		}
		if (originalDocumentDescriptor) {
			Object.defineProperty(globalThis, "document", originalDocumentDescriptor);
		} else {
			Reflect.deleteProperty(globalThis, "document");
		}
		URL.createObjectURL = originalCreateObjectURL;
		URL.revokeObjectURL = originalRevokeObjectURL;
	});

	test("does not mount workspace or instantiate EditorCore while checking, revoked, missing scope, or signed-out when guest is disabled", () => {
		let workspaceMounted = false;

		const renderGate = (state: NimiShellState, allowGuest = false) =>
			renderToStaticMarkup(
				<NimiShellProvider value={state}>
					<OpenCutWorkspaceGate
						allowGuest={allowGuest}
						renderWorkspace={() => {
							workspaceMounted = true;
							EditorCore.getInstance();
							return <div>workspace</div>;
						}}
						renderWaiting={(snapshot, { revoked }) => (
							<div data-waiting={snapshot.identity.status} data-revoked={String(revoked)}>
								waiting
							</div>
						)}
					/>
				</NimiShellProvider>,
			);

		// checking (never flashes guest even when allowGuest=true)
		const checkingHtml = renderGate(
			makeShellState(makeSnapshot({ status: "checking" }, null), null),
			true,
		);
		expect(checkingHtml).toContain("data-waiting=\"checking\"");
		expect(workspaceMounted).toBe(false);
		expect(EditorCore.peekInstance()).toBeNull();

		// signed-out with allowGuest=false
		const signedOutHtml = renderGate(
			makeShellState(makeSnapshot({ status: "signed-out" }, null), null),
			false,
		);
		expect(signedOutHtml).toContain("data-waiting=\"signed-out\"");
		expect(workspaceMounted).toBe(false);
		expect(EditorCore.peekInstance()).toBeNull();

		// revoked even with allowGuest=true must remain locked!
		const revokedHtml = renderGate(
			makeShellState({ ...makeSnapshot({ status: "signed-out" }, null), revoked: true }, null),
			true,
		);
		expect(revokedHtml).toContain("data-revoked=\"true\"");
		expect(workspaceMounted).toBe(false);
		expect(EditorCore.peekInstance()).toBeNull();

		// signed-in without active scope yet (Desktop identity WITHOUT accountId)
		const identitySignal = new AbortController().signal;
		const disconnectedHtml = renderGate(
			makeShellState(
				makeSnapshot(
					{
						status: "signed-in",
						user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
						viewKey: "desktop-view-a",
						signal: identitySignal,
					},
					null,
				),
				null,
			),
			true,
		);
		expect(disconnectedHtml).toContain("waiting");
		expect(workspaceMounted).toBe(false);
		expect(EditorCore.peekInstance()).toBeNull();
	});

	test("guest-preview mounts isolated local workspace on signed-out, isolates on sign-in, preserves dirty edits on transient disconnect, and locks on revoke", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;

		try {
			const observed: Array<{ key: string; isGuest: boolean; editor: EditorCore }> = [];
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				const editor = EditorCore.getInstance();
				observed.push({ key: workspaceKey, isGuest, editor });
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={(_snapshot, { revoked }) => (
								<div data-waiting="true" data-revoked={String(revoked)} />
							)}
						/>
					</NimiShellProvider>,
				);

			// 1. Cold guest visit mounts guest local workspace immediately.
			const guestHtml = render(
				makeShellState(makeSnapshot({ status: "signed-out" }, null), null),
			);
			expect(guestHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(guestHtml).toContain('data-guest="true"');
			expect(storageService.isGuestMode()).toBe(true);
			expect(storageService.getNimiScope()).toBeNull();
			const guestEditor = observed[0].editor;
			await storageService.saveProject({
				project: makeSampleProject("guest-proj", "Guest Draft"),
			});
			await guestEditor.project.loadAllProjects();
			expect(guestEditor.project.getSavedProjects().map((p) => p.name)).toEqual([
				"Guest Draft",
			]);

			// 2. Guest signs in -> guest EditorCore torn down synchronously, Account A has zero guest data.
			const accountA = createMockNimiScope("web-acct-a");
			const identityA = {
				status: "signed-in" as const,
				user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
				viewKey: "identity-a",
				signal: new AbortController().signal,
			};
			const authHtml = render(
				makeShellState(
					{
						...makeSnapshot(identityA, accountA.scope),
						view: { viewKey: "web-view-a", scope: accountA.scope },
					},
					accountA.scope,
				),
			);
			expect(authHtml).toContain('data-key="web-view-a"');
			expect(authHtml).toContain('data-guest="false"');
			expect(storageService.isGuestMode()).toBe(false);
			expect(storageService.getNimiScope()).toBe(accountA.scope);
			const editorA = observed[1].editor;
			expect(editorA).not.toBe(guestEditor);
			await editorA.project.loadAllProjects();
			expect(editorA.project.getSavedProjects()).toEqual([]);

			await storageService.saveProject({
				project: makeSampleProject("alice-proj", "Alice Personal Cut"),
			});
			await editorA.project.loadProject({ id: "alice-proj" });
			editorA.save.markDirty();

			// 3. Transient disconnect retains editorA and fails storage closed (NEVER guest mode!).
			accountA.controller.abort();
			const disconnectHtml = render(
				makeShellState(
					{
						...makeSnapshot(identityA, null),
						view: { viewKey: "web-view-a", scope: null },
					},
					null,
				),
			);
			expect(disconnectHtml).toContain('data-key="web-view-a"');
			expect(EditorCore.peekInstance()).toBe(editorA);
			expect(storageService.isGuestMode()).toBe(false);
			expect(storageService.getNimiScope()).toBeNull();
			expect(editorA.save.getIsDirty()).toBe(true);

			// 4. Revocation locks immediately, tears down editorA, NEVER falls back to guest mode!
			const revokedHtml = render(makeShellState({ ...makeSnapshot({ status: "signed-out" }, null), revoked: true }, null));
			expect(revokedHtml).toContain('data-waiting="true"');
			expect(revokedHtml).toContain('data-revoked="true"');
			expect(EditorCore.peekInstance()).toBeNull();
			expect(storageService.isGuestMode()).toBe(false);
			expect(storageService.getNimiScope()).toBeNull();

			// 5. Reconnect fresh session, then manual sign-out (not revoked) tears down editor and isolates private data from guest.
			const accountB = createMockNimiScope("web-acct-b");
			const identityB = {
				status: "signed-in" as const,
				user: { displayName: "Bob", handle: "@bob", avatarUrl: null },
				viewKey: "identity-b",
				signal: new AbortController().signal,
			};
			render(
				makeShellState(
					{
						...makeSnapshot(identityB, accountB.scope),
						view: { viewKey: "web-view-b", scope: accountB.scope },
					},
					accountB.scope,
				),
			);
			const editorB = EditorCore.peekInstance()!;
			await storageService.saveProject({
				project: makeSampleProject("bob-secret", "Bob Secret Cut"),
			});
			await editorB.project.loadAllProjects();
			expect(editorB.project.getSavedProjects().map((p) => p.name)).toEqual([
				"Bob Secret Cut",
			]);

			const afterSignOutHtml = render(
				makeShellState(makeSnapshot({ status: "signed-out" }, null), null),
			);
			expect(afterSignOutHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			const editorGuestAfter = EditorCore.peekInstance()!;
			expect(editorGuestAfter).not.toBe(editorB);
			expect(storageService.isGuestMode()).toBe(true);
			expect(storageService.getNimiScope()).toBeNull();
			await editorGuestAfter.project.loadAllProjects();
			expect(editorGuestAfter.project.getSavedProjects().map((p) => p.name)).toEqual([
				"Guest Draft",
			]);
		} finally {
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("keeps a dirty Web timeline across a new connection, but retires it on withdrawal", async () => {
		const first = createMockNimiScope("connection-1");
		const next = createMockNimiScope("connection-2");
		const identity = {
			status: "signed-in" as const,
			user: null,
			viewKey: "identity-1",
			signal: new AbortController().signal,
		};
		function render(scope: NimiAppScope | null, admitted = true) {
			const state = makeShellState({
				...makeSnapshot(identity, scope),
				view: admitted ? { viewKey: "web-1", scope } : null,
			}, scope);
			return renderToStaticMarkup(
				<NimiShellProvider value={state}>
					<OpenCutWorkspaceGate
						renderWorkspace={(key) => <div>{key}</div>}
						renderWaiting={() => <div>waiting</div>}
					/>
				</NimiShellProvider>,
			);
		}

		expect(render(first.scope)).toContain("web-1");
		const editor = EditorCore.getInstance();
		await storageService.saveProject({ project: makeSampleProject("draft", "Cut") });
		await editor.project.loadProject({ id: "draft" });
		editor.save.markDirty();
		first.controller.abort();
		expect(render(null)).toContain("web-1");
		expect(storageService.getNimiScope()).toBeNull();
		await editor.save.flush();
		expect(editor.save.getIsDirty()).toBe(true);

		expect(render(next.scope)).toContain("web-1");
		expect(EditorCore.peekInstance()).toBe(editor);
		expect(editor.project.getActiveOrNull()?.metadata.id).toBe("draft");
		expect(storageService.getNimiScope()).toBe(next.scope);
		await editor.save.flush();
		expect(editor.save.getIsDirty()).toBe(false);

		let finishWrite!: () => void;
		let started!: () => void;
		const writing = new Promise<void>((report) => { started = report; });
		next.writeJsonHook = () => new Promise<void>((release) => {
			finishWrite = release;
			started();
		});
		const pending = editor.save.flush();
		await writing;
		next.controller.abort();
		finishWrite();
		await pending;
		expect(editor.save.getIsDirty()).toBe(true);
		expect(render(null)).toContain("web-1");
		const recovered = createMockNimiScope("connection-3");
		expect(render(recovered.scope)).toContain("web-1");
		await editor.save.flush();
		expect(editor.save.getIsDirty()).toBe(false);
		expect(recovered.jsonFiles.size).toBeGreaterThan(0);

		// A withdrawn view ends the edit even if the transport still reports a live scope.
		expect(render(recovered.scope, false)).toContain("waiting");
		expect(EditorCore.peekInstance()).toBeNull();
		expect(storageService.getNimiScope()).toBeNull();
	});

	test("null -> scopeA -> scopeB synchronously resets EditorCore BEFORE new ProjectsPage reads EditorCore.getInstance() (Desktop identity without accountId)", async () => {
		const accountA = createMockNimiScope("desktop-view-1");
		const accountB = createMockNimiScope("desktop-view-2");

		// Pre-populate Account A and Account B Runtime storage independently.
		storageService.setNimiScope(accountA.scope);
		await storageService.saveProject({
			project: makeSampleProject("proj-a", "Alice Video"),
		});
		storageService.setNimiScope(accountB.scope);
		await storageService.saveProject({
			project: makeSampleProject("proj-b", "Bob Video"),
		});
		storageService.setNimiScope(null);

		const observedInRender: Array<{
			key: string;
			editor: EditorCore;
			isInitialized: boolean;
			savedNames: string[];
		}> = [];

		function FakeProjectsPage({ workspaceKey }: { workspaceKey: string }) {
			// Mirrors ProjectsPage calling useEditor() -> EditorCore.getInstance() during render!
			const editor = EditorCore.getInstance();
			observedInRender.push({
				key: workspaceKey,
				editor,
				isInitialized: editor.project.getIsInitialized(),
				savedNames: editor.project.getSavedProjects().map((p) => p.name),
			});
			return <div data-workspace={workspaceKey} />;
		}

		// Step 1: null -> scopeA (Desktop identity has NO accountId!)
		const identitySignalA = new AbortController().signal;
		const stateA = makeShellState(
			makeSnapshot(
				{
					status: "signed-in",
					user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
					viewKey: "desktop-view-1",
					signal: identitySignalA,
				},
				accountA.scope,
			),
			accountA.scope,
		);

		renderToStaticMarkup(
			<NimiShellProvider value={stateA}>
				<OpenCutWorkspaceGate
					renderWorkspace={(workspaceKey) => (
						<FakeProjectsPage key={workspaceKey} workspaceKey={workspaceKey} />
					)}
					renderWaiting={() => <div>waiting</div>}
				/>
			</NimiShellProvider>,
		);

		expect(observedInRender).toHaveLength(1);
		const editorA = observedInRender[0].editor;
		expect(observedInRender[0].isInitialized).toBe(false);
		expect(observedInRender[0].savedNames).toEqual([]);

		// Load Account A's projects into editorA (simulating ProjectsPage useEffect)
		await editorA.project.loadAllProjects();
		expect(editorA.project.getIsInitialized()).toBe(true);
		expect(editorA.project.getSavedProjects().map((p) => p.name)).toEqual([
			"Alice Video",
		]);
		await editorA.project.loadProject({ id: "proj-a" });
		expect(editorA.project.getActiveOrNull()?.metadata.id).toBe("proj-a");

		let pauseCalled = false;
		let saveStopCalled = false;
		const origPause = editorA.playback.pause.bind(editorA.playback);
		const origStop = editorA.save.stop.bind(editorA.save);
		editorA.playback.pause = () => {
			pauseCalled = true;
			origPause();
		};
		editorA.save.stop = () => {
			saveStopCalled = true;
			origStop();
		};

		// Step 2: scopeA -> scopeB (Desktop identity WITHOUT accountId!).
		// NOTE: We intentionally do NOT run editorA's passive useEffect cleanup before rendering scopeB,
		// reproducing React's exact render-before-passive-effect-cleanup order!
		const identitySignalB = new AbortController().signal;
		const stateB = makeShellState(
			makeSnapshot(
				{
					status: "signed-in",
					user: { displayName: "Bob", handle: "@bob", avatarUrl: null },
					viewKey: "desktop-view-2",
					signal: identitySignalB,
				},
				accountB.scope,
			),
			accountB.scope,
		);

		renderToStaticMarkup(
			<NimiShellProvider value={stateB}>
				<OpenCutWorkspaceGate
					renderWorkspace={(workspaceKey) => (
						<FakeProjectsPage key={workspaceKey} workspaceKey={workspaceKey} />
					)}
					renderWaiting={() => <div>waiting</div>}
				/>
			</NimiShellProvider>,
		);

		// Old EditorCore must have been torn down synchronously BEFORE FakeProjectsPage rendered!
		expect(pauseCalled).toBe(true);
		expect(saveStopCalled).toBe(true);
		expect(editorA.project.getActiveOrNull()).toBeNull();

		expect(observedInRender).toHaveLength(2);
		const editorB = observedInRender[1].editor;
		expect(editorB).not.toBe(editorA);
		expect(observedInRender[1].key).not.toBe(observedInRender[0].key);
		// Account B MUST NOT see Account A's savedProjects and MUST start uninitialized!
		expect(observedInRender[1].isInitialized).toBe(false);
		expect(observedInRender[1].savedNames).toEqual([]);

		// Even when old EditorWorkspace's delayed passive useEffect cleanup runs AFTER render,
		// it MUST NOT clobber the newly created editorB singleton!
		teardownActiveEditorCore(editorA);
		expect(EditorCore.peekInstance()).toBe(editorB);

		// Account B's ProjectsPage effect runs loadAllProjects() and sees ONLY Bob's project!
		await editorB.project.loadAllProjects();
		expect(editorB.project.getIsInitialized()).toBe(true);
		expect(editorB.project.getSavedProjects().map((p) => p.name)).toEqual([
			"Bob Video",
		]);

		// Step 3: scopeB -> null (sign-out with allowGuest=false or revocation) tears down editorB synchronously.
		const signedOutState = makeShellState(
			makeSnapshot({ status: "signed-out" }, null),
			null,
		);
		renderToStaticMarkup(
			<NimiShellProvider value={signedOutState}>
				<OpenCutWorkspaceGate
					allowGuest={false}
					renderWorkspace={(workspaceKey) => (
						<FakeProjectsPage key={workspaceKey} workspaceKey={workspaceKey} />
					)}
					renderWaiting={() => <div>waiting</div>}
				/>
			</NimiShellProvider>,
		);

		expect(EditorCore.peekInstance()).toBeNull();
		expect(storageService.getNimiScope()).toBeNull();
	});

	test("keeps active guest editor mounted across sign-in/connect so AI captions run directly on guest project without auto-upload", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:guest-ai-url";
		URL.revokeObjectURL = () => {};
		const mockWindow = makeMockWindow(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: mockWindow,
		});

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			const observed: Array<{ key: string; isGuest: boolean; editor: EditorCore }> = [];

			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				const editor = EditorCore.getInstance();
				observed.push({ key: workspaceKey, isGuest, editor });
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={(_snapshot, { revoked }) => (
								<div data-waiting="true" data-revoked={String(revoked)} />
							)}
						/>
					</NimiShellProvider>,
				);

			// 1. Cold guest visit opens guest workspace and loads sample project for editing.
			const guestHtml = render(
				makeShellState(makeSnapshot({ status: "signed-out" }, null), null),
			);
			expect(guestHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(storageService.isGuestMode()).toBe(true);
			expect(latestWorkspaceCtx!.isGuestWorkspace).toBe(true);
			expect(latestWorkspaceCtx!.canTransferOrSwitchToPersonal).toBe(false);

			const guestEditor = observed[0].editor;
			const seededId = await ensureGuestEntryProject();
			expect(seededId).toBe(GUEST_SAMPLE_PROJECT_ID);
			await guestEditor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });
			rememberActiveGuestEdit(GUEST_SAMPLE_PROJECT_ID);

			// User makes an unsaved timeline edit in guest mode.
			const initialScene = guestEditor.scenes.getActiveScene();
			const firstCaption = initialScene.tracks.overlay[0].elements[0];
			guestEditor.timeline.updateElements({
				updates: [
					{
						trackId: initialScene.tracks.overlay[0].id,
						elementId: firstCaption.id,
						patch: { params: { content: "Guest edit before AI sign-in" } },
					},
				],
			});
			expect(guestEditor.save.getIsDirty()).toBe(true);

			// 2. Background recheck ("checking") must NOT tear down guest editor.
			const checkingHtml = render(
				makeShellState(makeSnapshot({ status: "checking" }, null), null),
			);
			expect(checkingHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);

			// 3. User signs in via Nimi Center (identity signed-in, PC connecting: scope still null).
			const accountA = createMockNimiScope("web-acct-a-ai");
			const identityA = {
				status: "signed-in" as const,
				user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
				viewKey: "identity-a",
				signal: new AbortController().signal,
			};
			const connectingHtml = render(
				makeShellState(
					{
						...makeSnapshot(identityA, null),
						runtime: { status: "connecting", stage: "connecting" },
						view: null,
					},
					null,
				),
			);
			expect(connectingHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(storageService.isGuestMode()).toBe(true);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);

			// 4. PC connects -> live scope arrives! Active guest editor MUST stay mounted & alive!
			const connectedHtml = render(
				makeShellState(
					{
						...makeSnapshot(identityA, accountA.scope),
						view: { viewKey: "web-view-a", scope: accountA.scope },
					},
					accountA.scope,
				),
			);
			expect(connectedHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(connectedHtml).toContain('data-guest="true"');
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(guestEditor.project.getActiveOrNull()?.metadata.id).toBe(
				GUEST_SAMPLE_PROJECT_ID,
			);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
			expect(storageService.isGuestMode()).toBe(true);
			// Zero forced migration or auto-upload to personal storage!
			expect(accountA.jsonFiles.size).toBe(0);
			expect(accountA.assetFiles.size).toBe(0);
			// Connected Nimi scope is exposed for AI and explicit user choices!
			expect(latestWorkspaceCtx!.isGuestWorkspace).toBe(true);
			expect(latestWorkspaceCtx!.connectedScope).toBe(accountA.scope);
			expect(latestWorkspaceCtx!.canTransferOrSwitchToPersonal).toBe(true);

			// 5. Invoke real AI transcription using the live Nimi scope directly on the open guest project!
			const audioAsset = guestEditor.media
				.getAssets()
				.find((asset) => asset.type === "audio");
			expect(audioAsset).toBeDefined();
			const captions = await transcribeTimeline(
				latestWorkspaceCtx!.connectedScope!,
				audioAsset!.file,
				"auto",
				accountA.scope.signal,
			);
			expect(captions.length).toBeGreaterThan(0);
			expect(captions[0].text).toBe("Hello Nimi captions.");
			expect(accountA.uploadedAiArtifacts).toHaveLength(1);

			installMockMeasurementDocument();
			const insertedTrackId = insertCaptionChunksAsTextTrack({
				editor: guestEditor,
				captions,
			});
			expect(insertedTrackId).not.toBeNull();
			await guestEditor.save.flush();

			// Generated captions are saved to local guest storage; personal storage STILL untouched!
			expect(accountA.jsonFiles.size).toBe(0);
			expect(accountA.assetFiles.size).toBe(0);
			const savedGuest = await storageService.loadProject({
				id: GUEST_SAMPLE_PROJECT_ID,
			});
			const allCaptionTexts = savedGuest!.project.scenes[0].tracks.overlay.flatMap(
				(track) =>
					track.type === "text"
						? track.elements.map((el) => (el as TextElement).params.content)
						: [],
			);
			expect(allCaptionTexts).toContain("Guest edit before AI sign-in");
			expect(allCaptionTexts).toContain("Hello Nimi captions.");
		} finally {
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("preserves active guest project on sign-out and revocation while clearing Nimi scope and aborting in-flight AI work", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:guest-revoke-url";
		URL.revokeObjectURL = () => {};
		const mockWindow = makeMockWindow(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: mockWindow,
		});

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				EditorCore.getInstance();
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={(_snapshot, { revoked }) => (
								<div data-waiting="true" data-revoked={String(revoked)} />
							)}
						/>
					</NimiShellProvider>,
				);

			// Start in guest editor and sign in.
			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			const guestEditor = EditorCore.peekInstance()!;
			await ensureGuestEntryProject();
			await guestEditor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });

			const accountA = createMockNimiScope("web-acct-a-revoke");
			let aiUploadStarted!: () => void;
			const uploadStartedPromise = new Promise<void>((resolve) => {
				aiUploadStarted = resolve;
			});
			accountA.transcribeHook = (signal) =>
				new Promise<void>((_resolve, reject) => {
					aiUploadStarted();
					signal?.addEventListener(
						"abort",
						() => reject(new DOMException("Aborted", "AbortError")),
						{ once: true },
					);
				});

			const identityA = {
				status: "signed-in" as const,
				user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
				viewKey: "identity-a",
				signal: new AbortController().signal,
			};
			render(
				makeShellState(
					{
						...makeSnapshot(identityA, accountA.scope),
						view: { viewKey: "web-view-a", scope: accountA.scope },
					},
					accountA.scope,
				),
			);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(latestWorkspaceCtx!.canTransferOrSwitchToPersonal).toBe(true);

			// Start an in-flight AI transcription call and make a dirty local timeline edit.
			const audioAsset = guestEditor.media
				.getAssets()
				.find((asset) => asset.type === "audio")!;
			const inFlightTranscribe = transcribeTimeline(
				accountA.scope,
				audioAsset.file,
				"auto",
				accountA.scope.signal,
			);
			await uploadStartedPromise;
			guestEditor.save.markDirty();

			// Revocation while in guest workspace: aborts AI, clears Nimi runtime refs,
			// but keeps local guest editor mounted and dirty edits intact!
			accountA.controller.abort();
			await expect(inFlightTranscribe).rejects.toThrow();

			const afterRevokeHtml = render(makeShellState({ ...makeSnapshot({ status: "signed-out" }, null), revoked: true }, null));
			expect(afterRevokeHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(afterRevokeHtml).toContain('data-guest="true"');
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(guestEditor.project.getActiveOrNull()?.metadata.id).toBe(
				GUEST_SAMPLE_PROJECT_ID,
			);
			expect(guestEditor.save.getIsDirty()).toBe(true);
			expect(storageService.isGuestMode()).toBe(true);
			expect(latestWorkspaceCtx!.connectedScope).toBeNull();
			expect(latestWorkspaceCtx!.canTransferOrSwitchToPersonal).toBe(false);

			// Local guest edits still save cleanly after revocation.
			await guestEditor.save.flush();
			expect(guestEditor.save.getIsDirty()).toBe(false);

			// Reconnect and then sign out manually while still in guest workspace:
			// local guest editor remains alive with Nimi scope cleared.
			const accountB = createMockNimiScope("web-acct-b-signout");
			const identityB = {
				status: "signed-in" as const,
				user: { displayName: "Bob", handle: "@bob", avatarUrl: null },
				viewKey: "identity-b",
				signal: new AbortController().signal,
			};
			render(
				makeShellState(
					{
						...makeSnapshot(identityB, accountB.scope),
						view: { viewKey: "web-view-b", scope: accountB.scope },
					},
					accountB.scope,
				),
			);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(latestWorkspaceCtx!.connectedScope).toBe(accountB.scope);

			accountB.controller.abort();
			const afterSignOutHtml = render(
				makeShellState(makeSnapshot({ status: "signed-out" }, null), null),
			);
			expect(afterSignOutHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(latestWorkspaceCtx!.connectedScope).toBeNull();
			expect(latestWorkspaceCtx!.canTransferOrSwitchToPersonal).toBe(false);
		} finally {
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("explicit Save copy to My Projects copies timeline, captions & media cleanly, keeps guest editor mounted until explicit switch, and rolls back on failure without harming guest draft", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:copy-test-url";
		URL.revokeObjectURL = () => {};
		const mockWindow = makeMockWindow(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: mockWindow,
		});

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				EditorCore.getInstance();
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={(_snapshot, { revoked }) => (
								<div data-waiting="true" data-revoked={String(revoked)} />
							)}
						/>
					</NimiShellProvider>,
				);

			// 1. Open guest sample project, edit caption, insert an extra AI caption track (leave dirty!).
			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			const guestEditor = EditorCore.peekInstance()!;
			await ensureGuestEntryProject();
			await guestEditor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });

			const originalAudioAsset = guestEditor.media
				.getAssets()
				.find((asset) => asset.type === "audio")!;
			const originalAudioBytes = new Uint8Array(
				await originalAudioAsset.file.arrayBuffer(),
			);

			installMockMeasurementDocument();
			insertCaptionChunksAsTextTrack({
				editor: guestEditor,
				captions: [{ text: "Saved AI subtitle line", startTime: 0.2, duration: 1.5 }],
			});
			expect(guestEditor.save.getIsDirty()).toBe(true);

			// Sign in with Account A -> stays in guest editor.
			const accountA = createMockNimiScope("web-acct-a-copy");
			const identityA = {
				status: "signed-in" as const,
				user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
				viewKey: "identity-a",
				signal: new AbortController().signal,
			};
			const signedInState = makeShellState(
				{
					...makeSnapshot(identityA, accountA.scope),
					view: { viewKey: "web-view-a", scope: accountA.scope },
				},
				accountA.scope,
			);
			render(signedInState);
			expect(EditorCore.peekInstance()).toBe(guestEditor);

			// 2. Simulate failure on 2nd media asset write: must roll back partial writes
			//    in personal storage and keep guest editor + guest copy 100% intact!
			let assetWriteAttempts = 0;
			accountA.writeAssetHook = async () => {
				assetWriteAttempts += 1;
				if (assetWriteAttempts === 2) {
					throw new Error("Simulated personal storage write failure");
				}
			};
			const failedCopy = await latestWorkspaceCtx!.saveGuestProjectCopyToPersonal();
			expect(failedCopy).toBeNull();
			expect(accountA.jsonFiles.size).toBe(0);
			expect(accountA.assetFiles.size).toBe(0);
			expect(storageService.isGuestMode()).toBe(true);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(guestEditor.project.getActiveOrNull()?.metadata.id).toBe(
				GUEST_SAMPLE_PROJECT_ID,
			);

			// 3. Aborted scope direct copy check fails with NimiStorageAbortedError without touching guest.
			const abortedAccount = createMockNimiScope("web-acct-aborted-copy");
			abortedAccount.controller.abort();
			await expect(
				copyGuestProjectToNimiScope({
					scope: abortedAccount.scope,
					projectId: GUEST_SAMPLE_PROJECT_ID,
					editor: guestEditor,
				}),
			).rejects.toBeInstanceOf(NimiStorageAbortedError);
			expect(storageService.isGuestMode()).toBe(true);

			// 4. Clear failure hook -> explicit "Save copy to My Projects" succeeds
			//    and keeps the current guest editor mounted (never auto-tearing down EditorCore)!
			accountA.writeAssetHook = undefined;
			const copied = await latestWorkspaceCtx!.saveGuestProjectCopyToPersonal();
			expect(copied).not.toBeNull();
			expect(isGuestProjectId(copied!.projectId)).toBe(false);
			expect(copied!.projectName).toBe("Sample Cut");
			expect(copied!.copiedMediaCount).toBe(3);
			expect(copied!.editedDuringCopy).toBe(false);

			// Re-rendering without explicit switch keeps the guest editor alive & intact.
			const stayedGuestHtml = render(signedInState);
			expect(stayedGuestHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(stayedGuestHtml).toContain('data-guest="true"');
			expect(storageService.isGuestMode()).toBe(true);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);

			// 5. Explicit switch to the saved copy (matching toast "Open in My Projects" action):
			const openedCopy = await latestWorkspaceCtx!.openPersonalWorkspace({
				projectId: copied!.projectId,
			});
			expect(openedCopy).toBe(true);

			// Re-render gate (mirrors React re-render triggered by requestPersonalWorkspaceSwitch):
			const personalHtml = render(signedInState);
			expect(personalHtml).toContain('data-key="web-view-a"');
			expect(personalHtml).toContain('data-guest="false"');
			expect(storageService.isGuestMode()).toBe(false);
			expect(storageService.getNimiScope()).toBe(accountA.scope);
			const personalEditor = EditorCore.peekInstance()!;
			expect(personalEditor).not.toBe(guestEditor);
			// Hash routes directly into the newly saved personal project!
			expect(mockWindow.location.hash).toBe(`#/editor/${copied!.projectId}`);

			// Verify full personal project fidelity (timeline, AI captions, and binary media bytes!).
			await personalEditor.project.loadProject({ id: copied!.projectId });
			const loadedPersonal = personalEditor.project.getActive();
			expect(loadedPersonal.metadata.name).toBe("Sample Cut");
			expect(loadedPersonal.scenes[0].tracks.main.elements).toHaveLength(2);
			const personalCaptionTexts = loadedPersonal.scenes[0].tracks.overlay.flatMap(
				(track) =>
					track.type === "text"
						? track.elements.map((el) => (el as TextElement).params.content)
						: [],
			);
			expect(personalCaptionTexts).toContain("Saved AI subtitle line");

			const personalMedia = personalEditor.media.getAssets();
			expect(personalMedia).toHaveLength(3);
			const copiedAudio = personalMedia.find((asset) => asset.type === "audio")!;
			expect(new Uint8Array(await copiedAudio.file.arrayBuffer())).toEqual(
				originalAudioBytes,
			);

			// Sign out from personal workspace -> returns cleanly to guest workspace;
			// original guest copy is STILL intact and personal project is invisible!
			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			expect(storageService.isGuestMode()).toBe(true);
			expect(await storageService.loadProject({ id: GUEST_SAMPLE_PROJECT_ID })).not.toBeNull();
			expect(await storageService.loadProject({ id: copied!.projectId })).toBeNull();
		} finally {
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("openPersonalWorkspace refuses to leave guest workspace when flushing dirty edits fails", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		const originalSaveProject = storageService.saveProject.bind(storageService);
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:flush-fail-url";
		URL.revokeObjectURL = () => {};
		const mockWindow = makeMockWindow(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: mockWindow,
		});

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				EditorCore.getInstance();
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={() => <div data-waiting="true" />}
						/>
					</NimiShellProvider>,
				);

			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			const guestEditor = EditorCore.peekInstance()!;
			await ensureGuestEntryProject();
			await guestEditor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });

			const scene = guestEditor.scenes.getActiveScene();
			guestEditor.timeline.updateElements({
				updates: [
					{
						trackId: scene.tracks.overlay[0].id,
						elementId: scene.tracks.overlay[0].elements[0].id,
						patch: { params: { content: "Unsaved edit protected on flush error" } },
					},
				],
			});
			expect(guestEditor.save.getIsDirty()).toBe(true);

			const accountA = createMockNimiScope("web-acct-a-flush-fail");
			const signedInState = makeShellState(
				{
					...makeSnapshot(
						{
							status: "signed-in",
							user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
							viewKey: "identity-a",
							signal: new AbortController().signal,
						},
						accountA.scope,
					),
					view: { viewKey: "web-view-a", scope: accountA.scope },
				},
				accountA.scope,
			);
			render(signedInState);
			expect(EditorCore.peekInstance()).toBe(guestEditor);

			// 1. Underlying storageService.saveProject failure keeps SaveManager dirty and blocks switch.
			storageService.saveProject = async () => {
				throw new Error("Simulated local guest storage failure");
			};
			expect(await latestWorkspaceCtx!.openPersonalWorkspace()).toBe(false);
			expect(guestEditor.save.getIsDirty()).toBe(true);
			expect(render(signedInState)).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(storageService.isGuestMode()).toBe(true);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);

			// 2. Direct flush() throw also blocks switch and keeps guest editor mounted.
			storageService.saveProject = originalSaveProject;
			const originalFlush = guestEditor.save.flush.bind(guestEditor.save);
			guestEditor.save.flush = async () => {
				throw new Error("Simulated flush throw");
			};
			expect(await latestWorkspaceCtx!.openPersonalWorkspace()).toBe(false);
			expect(guestEditor.save.getIsDirty()).toBe(true);
			expect(render(signedInState)).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(EditorCore.peekInstance()).toBe(guestEditor);

			// 3. Once flush works again, openPersonalWorkspace flushes locally and switches cleanly.
			guestEditor.save.flush = originalFlush;
			expect(await latestWorkspaceCtx!.openPersonalWorkspace()).toBe(true);
			expect(guestEditor.save.getIsDirty()).toBe(false);
			const persistedGuest = await storageService.loadProject({
				id: GUEST_SAMPLE_PROJECT_ID,
			});
			const persistedText = (
				persistedGuest!.project.scenes[0].tracks.overlay[0]
					.elements[0] as TextElement
			).params.content;
			expect(persistedText).toBe("Unsaved edit protected on flush error");
			expect(render(signedInState)).toContain('data-key="web-view-a"');
			expect(storageService.isGuestMode()).toBe(false);
		} finally {
			storageService.saveProject = originalSaveProject;
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("saveGuestProjectCopyToPersonal preserves concurrent mid-copy timeline edits without tearing down guest EditorCore", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:mid-copy-edit-url";
		URL.revokeObjectURL = () => {};
		const mockWindow = makeMockWindow(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: mockWindow,
		});

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				EditorCore.getInstance();
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={() => <div data-waiting="true" />}
						/>
					</NimiShellProvider>,
				);

			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			const guestEditor = EditorCore.peekInstance()!;
			await ensureGuestEntryProject();
			await guestEditor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });

			const scene = guestEditor.scenes.getActiveScene();
			const captionTrackId = scene.tracks.overlay[0].id;
			const captionElementId = scene.tracks.overlay[0].elements[0].id;
			guestEditor.timeline.updateElements({
				updates: [
					{
						trackId: captionTrackId,
						elementId: captionElementId,
						patch: { params: { content: "Pre-copy snapshot caption" } },
					},
				],
			});

			const accountA = createMockNimiScope("web-acct-a-mid-copy-edit");
			const signedInState = makeShellState(
				{
					...makeSnapshot(
						{
							status: "signed-in",
							user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
							viewKey: "identity-a",
							signal: new AbortController().signal,
						},
						accountA.scope,
					),
					view: { viewKey: "web-view-a", scope: accountA.scope },
				},
				accountA.scope,
			);
			render(signedInState);

			let signalWriteStarted!: () => void;
			let releaseWrite!: () => void;
			const writeStarted = new Promise<void>((resolve) => {
				signalWriteStarted = resolve;
			});
			let pausedOnce = false;
			accountA.writeAssetHook = () => {
				if (pausedOnce) return Promise.resolve();
				pausedOnce = true;
				return new Promise<void>((resolve) => {
					releaseWrite = resolve;
					signalWriteStarted();
				});
			};

			const copyPromise = latestWorkspaceCtx!.saveGuestProjectCopyToPersonal();
			await writeStarted;

			// User keeps editing the guest timeline while media copy is in flight!
			guestEditor.timeline.updateElements({
				updates: [
					{
						trackId: captionTrackId,
						elementId: captionElementId,
						patch: { params: { content: "Mid-copy edit that must survive" } },
					},
				],
			});
			expect(guestEditor.save.getIsDirty()).toBe(true);

			releaseWrite();
			const copied = await copyPromise;
			expect(copied).not.toBeNull();
			expect(copied!.editedDuringCopy).toBe(true);

			// Guest EditorCore stays mounted with mid-copy edits intact and still dirty/unsaved (never discarded!).
			expect(render(signedInState)).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(storageService.isGuestMode()).toBe(true);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
			expect(guestEditor.save.getIsDirty()).toBe(true);
			const liveCaption = (
				guestEditor.scenes.getActiveScene().tracks.overlay[0]
					.elements[0] as TextElement
			).params.content;
			expect(liveCaption).toBe("Mid-copy edit that must survive");

			// Explicit openPersonalWorkspace flushes the mid-copy edit to local guest storage before switching!
			expect(
				await latestWorkspaceCtx!.openPersonalWorkspace({
					projectId: copied!.projectId,
				}),
			).toBe(true);
			expect(guestEditor.save.getIsDirty()).toBe(false);
			const savedGuest = await storageService.loadProject({
				id: GUEST_SAMPLE_PROJECT_ID,
			});
			expect(
				(
					savedGuest!.project.scenes[0].tracks.overlay[0]
						.elements[0] as TextElement
				).params.content,
			).toBe("Mid-copy edit that must survive");

			// Personal workspace opens the saved copy cleanly with the pre-copy snapshot.
			expect(render(signedInState)).toContain('data-key="web-view-a"');
			expect(mockWindow.location.hash).toBe(`#/editor/${copied!.projectId}`);
			const personalEditor = EditorCore.peekInstance()!;
			await personalEditor.project.loadProject({ id: copied!.projectId });
			expect(
				(
					personalEditor.project.getActive().scenes[0].tracks.overlay[0]
						.elements[0] as TextElement
				).params.content,
			).toBe("Pre-copy snapshot caption");
		} finally {
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("explicit Open My Projects switches to personal /projects, OAuth reload preserves active guest edit, and cold-start authenticated enters personal workspace directly", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:switch-test-url";
		URL.revokeObjectURL = () => {};
		const mockWindow = makeMockWindow(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: mockWindow,
		});

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				EditorCore.getInstance();
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={(_snapshot, { revoked }) => (
								<div data-waiting="true" data-revoked={String(revoked)} />
							)}
						/>
					</NimiShellProvider>,
				);

			// 1. Guest edits project -> signs in -> explicitly clicks "Open My Projects".
			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			const guestEditor = EditorCore.peekInstance()!;
			await ensureGuestEntryProject();
			await guestEditor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });
			const scene = guestEditor.scenes.getActiveScene();
			guestEditor.timeline.updateElements({
				updates: [
					{
						trackId: scene.tracks.overlay[0].id,
						elementId: scene.tracks.overlay[0].elements[0].id,
						patch: { params: { content: "Flushed before Open My Projects" } },
					},
				],
			});
			expect(guestEditor.save.getIsDirty()).toBe(true);

			const accountA = createMockNimiScope("web-acct-a-open-my-projects");
			const identityA = {
				status: "signed-in" as const,
				user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
				viewKey: "identity-a",
				signal: new AbortController().signal,
			};
			const signedInState = makeShellState(
				{
					...makeSnapshot(identityA, accountA.scope),
					view: { viewKey: "web-view-a", scope: accountA.scope },
				},
				accountA.scope,
			);
			render(signedInState);
			expect(EditorCore.peekInstance()).toBe(guestEditor);

			const switched = await latestWorkspaceCtx!.openPersonalWorkspace();
			expect(switched).toBe(true);
			// Dirty guest edit was flushed locally BEFORE switching!
			expect(guestEditor.save.getIsDirty()).toBe(false);

			const personalHtml = render(signedInState);
			expect(personalHtml).toContain('data-key="web-view-a"');
			expect(personalHtml).toContain('data-guest="false"');
			expect(mockWindow.location.hash).toBe("#/projects");
			expect(EditorCore.peekInstance()).not.toBe(guestEditor);
			expect(accountA.jsonFiles.size).toBe(0);

			// 2. Simulate full-page Web OAuth redirect reload from an active guest edit:
			//    fresh mountedViewKey (null), sessionStorage has active guest projectId,
			//    and OAuth clearCallback restored #/editor/<projectId>.
			resetEditorWorkspace();
			mockWindow.location.hash = `#/editor/${GUEST_SAMPLE_PROJECT_ID}`;
			rememberActiveGuestEdit(GUEST_SAMPLE_PROJECT_ID);

			const resumedGuestHtml = render(signedInState);
			expect(resumedGuestHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(resumedGuestHtml).toContain('data-guest="true"');
			expect(storageService.isGuestMode()).toBe(true);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);

			// 3. Cold-start authenticated user (fresh tab: empty sessionStorage, #/) enters personal workspace directly!
			resetEditorWorkspace();
			clearActiveGuestEdit();
			mockWindow.location.hash = "#/";
			const coldAuthHtml = render(signedInState);
			expect(coldAuthHtml).toContain('data-key="web-view-a"');
			expect(coldAuthHtml).toContain('data-guest="false"');
			expect(storageService.isGuestMode()).toBe(false);
			expect(storageService.getNimiScope()).toBe(accountA.scope);

			// 4. Custom UUID guest project (not prefixed opencut-guest-): stays in guest across sign-in,
			//    stays in guest /projects after closing project (retainedGuestWorkspace) until explicit switch,
			//    and preserves custom UUID across OAuth redirect reload!
			resetEditorWorkspace();
			mockWindow.location.hash = "#/";
			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			const customGuestEditor = EditorCore.peekInstance()!;
			const customGuestId = await customGuestEditor.project.createNewProject({
				name: "Custom Guest Cut",
			});
			expect(isGuestProjectId(customGuestId)).toBe(false);
			mockWindow.location.hash = `#/editor/${customGuestId}`;
			rememberActiveGuestEdit(customGuestId);

			// Sign in mid-edit -> stays in guest editor on the custom UUID project.
			render(signedInState);
			expect(EditorCore.peekInstance()).toBe(customGuestEditor);
			expect(storageService.isGuestMode()).toBe(true);

			// User clicks "Exit project" -> active project closes & hash becomes #/projects,
			// but because they signed in during a guest edit, they remain in guest /projects
			// (seeing their local draft + "Open My Projects") instead of abruptly disappearing!
			customGuestEditor.project.closeProject();
			clearActiveGuestEdit(customGuestId);
			mockWindow.location.hash = "#/projects";
			const guestProjectsAfterExitHtml = render(signedInState);
			expect(guestProjectsAfterExitHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(storageService.isGuestMode()).toBe(true);
			expect(latestWorkspaceCtx!.canTransferOrSwitchToPersonal).toBe(true);

			// OAuth reload on the custom UUID guest project also resumes guest workspace cleanly.
			resetEditorWorkspace();
			mockWindow.location.hash = `#/editor/${customGuestId}`;
			rememberActiveGuestEdit(customGuestId);
			const resumedCustomHtml = render(signedInState);
			expect(resumedCustomHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(storageService.isGuestMode()).toBe(true);
		} finally {
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("preserves guest edit continuity across cold checking -> signed-in connecting -> connected frames on Web OAuth redirect and F5 reload for both sample and custom UUID projects", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:oauth-reload-url";
		URL.revokeObjectURL = () => {};

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				EditorCore.getInstance();
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={(snapshot, { revoked }) => (
								<div
									data-waiting={snapshot.identity.status}
									data-revoked={String(revoked)}
								/>
							)}
						/>
					</NimiShellProvider>,
				);

			// Scenario A: Sample guest project returning from Web OAuth redirect where
			// query params (?code=&state=) are ALREADY stripped and hash is empty ("")
			// before returnPath restores #/editor/... (cold state: mountedViewKey === null).
			const oauthWindowSample = makeMockWindow("", "");
			Object.defineProperty(globalThis, "window", {
				configurable: true,
				value: oauthWindowSample,
			});
			rememberActiveGuestEdit(GUEST_SAMPLE_PROJECT_ID);

			// Frame 1: cold checking -> waiting MUST NOT wipe GUEST_EDIT_CONTINUITY_KEY!
			const sampleFrame1 = render(
				makeShellState(makeSnapshot({ status: "checking" }, null), null),
			);
			expect(sampleFrame1).toContain('data-waiting="checking"');
			expect(readStoredActiveGuestEdit()).toBe(GUEST_SAMPLE_PROJECT_ID);

			// Frame 2: signed-in + connecting (scope null) -> mounts GUEST_WORKSPACE_KEY!
			const accountA = createMockNimiScope("web-oauth-sample-acct");
			const identityA = {
				status: "signed-in" as const,
				user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
				viewKey: "identity-a",
				signal: new AbortController().signal,
			};
			const sampleFrame2 = render(
				makeShellState(
					{
						...makeSnapshot(identityA, null),
						runtime: { status: "connecting", stage: "connecting" },
						view: null,
					},
					null,
				),
			);
			expect(sampleFrame2).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(sampleFrame2).toContain('data-guest="true"');
			expect(storageService.isGuestMode()).toBe(true);
			expect(readStoredActiveGuestEdit()).toBe(GUEST_SAMPLE_PROJECT_ID);
			const sampleGuestEditor = EditorCore.peekInstance()!;

			// Frame 3: signed-in + connected (live scope) -> stays on GUEST_WORKSPACE_KEY,
			// same EditorCore instance, zero writes to personal storage!
			const sampleFrame3 = render(
				makeShellState(
					{
						...makeSnapshot(identityA, accountA.scope),
						view: { viewKey: "web-view-a", scope: accountA.scope },
					},
					accountA.scope,
				),
			);
			expect(sampleFrame3).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(sampleFrame3).toContain('data-guest="true"');
			expect(EditorCore.peekInstance()).toBe(sampleGuestEditor);
			expect(storageService.isGuestMode()).toBe(true);
			expect(latestWorkspaceCtx!.connectedScope).toBe(accountA.scope);
			expect(latestWorkspaceCtx!.canTransferOrSwitchToPersonal).toBe(true);
			expect(accountA.jsonFiles.size).toBe(0);
			expect(accountA.assetFiles.size).toBe(0);

			// Scenario B: Custom UUID guest project on F5 reload (#/editor/<customUuid>) AND
			// OAuth callback reload (empty hash, no ?code=/?state=).
			const customUuid = "550e8400-e29b-41d4-a716-446655440099";
			expect(isGuestProjectId(customUuid)).toBe(false);

			// Reset to clean cold state BEFORE persisting continuity (simulating fresh page load).
			resetEditorWorkspace();
			clearActiveGuestEdit();
			const reloadWindowCustom = makeMockWindow(`#/editor/${customUuid}`, "");
			Object.defineProperty(globalThis, "window", {
				configurable: true,
				value: reloadWindowCustom,
			});
			rememberActiveGuestEdit(customUuid);

			// Frame 1: checking -> waiting preserves customUuid continuity!
			const customFrame1 = render(
				makeShellState(makeSnapshot({ status: "checking" }, null), null),
			);
			expect(customFrame1).toContain('data-waiting="checking"');
			expect(readStoredActiveGuestEdit()).toBe(customUuid);

			// Frame 2: signed-in + connecting -> mounts GUEST_WORKSPACE_KEY!
			const accountB = createMockNimiScope("web-oauth-custom-acct");
			const identityB = {
				status: "signed-in" as const,
				user: { displayName: "Bob", handle: "@bob", avatarUrl: null },
				viewKey: "identity-b",
				signal: new AbortController().signal,
			};
			const customFrame2 = render(
				makeShellState(
					{
						...makeSnapshot(identityB, null),
						runtime: { status: "connecting", stage: "connecting" },
						view: null,
					},
					null,
				),
			);
			expect(customFrame2).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(customFrame2).toContain('data-guest="true"');
			expect(reloadWindowCustom.location.hash).toBe(`#/editor/${customUuid}`);
			expect(readStoredActiveGuestEdit()).toBe(customUuid);
			const customGuestEditor = EditorCore.peekInstance()!;

			// Frame 3: signed-in + connected -> stays on GUEST_WORKSPACE_KEY, zero personal storage writes!
			const customFrame3 = render(
				makeShellState(
					{
						...makeSnapshot(identityB, accountB.scope),
						view: { viewKey: "web-view-b", scope: accountB.scope },
					},
					accountB.scope,
				),
			);
			expect(customFrame3).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(customFrame3).toContain('data-guest="true"');
			expect(EditorCore.peekInstance()).toBe(customGuestEditor);
			expect(storageService.isGuestMode()).toBe(true);
			expect(reloadWindowCustom.location.hash).toBe(`#/editor/${customUuid}`);
			expect(latestWorkspaceCtx!.connectedScope).toBe(accountB.scope);
			expect(accountB.jsonFiles.size).toBe(0);
			expect(accountB.assetFiles.size).toBe(0);

			// Scenario C: Cold-start authenticated user (fresh tab, NO stored guest continuity)
			// through the exact same checking -> connecting -> connected frames enters personal workspace directly!
			resetEditorWorkspace();
			clearActiveGuestEdit();
			const freshAuthWindow = makeMockWindow("#/", "");
			Object.defineProperty(globalThis, "window", {
				configurable: true,
				value: freshAuthWindow,
			});

			expect(
				render(makeShellState(makeSnapshot({ status: "checking" }, null), null)),
			).toContain('data-waiting="checking"');
			expect(
				render(
					makeShellState(
						{
							...makeSnapshot(identityA, null),
							runtime: { status: "connecting", stage: "connecting" },
							view: null,
						},
						null,
					),
				),
			).toContain('data-waiting="signed-in"');
			const coldAuthFrame3 = render(
				makeShellState(
					{
						...makeSnapshot(identityA, accountA.scope),
						view: { viewKey: "web-view-a", scope: accountA.scope },
					},
					accountA.scope,
				),
			);
			expect(coldAuthFrame3).toContain('data-key="web-view-a"');
			expect(coldAuthFrame3).toContain('data-guest="false"');
			expect(storageService.isGuestMode()).toBe(false);
			expect(storageService.getNimiScope()).toBe(accountA.scope);
		} finally {
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("a pending project save preserves newer settings in the editor, follow-up write and guest copy", async () => {
		syncEditorWorkspaceTarget({ kind: "guest", viewKey: GUEST_WORKSPACE_KEY });
		const editor = EditorCore.getInstance();
		const project = makeSampleProject(GUEST_SAMPLE_PROJECT_ID, "Guest cut");
		project.metadata.thumbnail = "sample";
		await storageService.saveProject({ project });
		await editor.project.loadProject({ id: project.metadata.id });
		await editor.project.updateSettings({
			settings: { fps: { numerator: 24, denominator: 1 } },
		});

		const written = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const save = storageService.saveProject.bind(storageService);
		const writes: number[] = [];
		const spy = spyOn(storageService, "saveProject").mockImplementation(
			async (input) => {
				writes.push(input.project.settings.fps.numerator);
				await save(input);
				written.resolve();
				await released.promise;
			},
		);
		try {
			const pending = editor.save.flush();
			await written.promise;
			const fps = { numerator: 30, denominator: 1 };
			await editor.project.updateSettings({ settings: { fps } });
			expect(editor.project.getActive().settings.fps).toEqual(fps);
			const { scope } = createMockNimiScope("personal-copy");
			const copying = copyGuestProjectToNimiScope({
				scope,
				projectId: project.metadata.id,
				editor,
			});
			released.resolve();
			await pending;
			const copied = await copying;
			const local = await storageService.loadProject({ id: project.metadata.id });
			const personal = new StorageService();
			personal.setNimiScope(scope);
			const remote = await personal.loadProject({ id: copied.projectId });

			expect(writes).toEqual([24, 30]);
			expect(editor.project.getActive().settings.fps).toEqual(fps);
			expect(local?.project.settings.fps).toEqual(fps);
			expect(remote?.project.settings.fps).toEqual(fps);
			expect(editor.save.getIsDirty()).toBe(false);
			expect(storageService.isGuestMode()).toBe(true);
		} finally {
			released.resolve();
			spy.mockRestore();
		}
	});

	test.each(["switch", "close"])(
		"a pending project save does not reactivate the previous project after %s",
		async (action) => {
			const backend = createMockNimiScope("project-switch");
			syncEditorWorkspaceTarget({ kind: "authenticated", viewKey: "project-switch", scope: backend.scope });
			const editor = EditorCore.getInstance();
			for (const id of ["first", "second"]) {
				const project = makeSampleProject(id, id);
				project.metadata.thumbnail = "sample";
				await storageService.saveProject({ project });
			}
			await editor.project.loadProject({ id: "first" });
			const writing = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			backend.writeJsonHook = async () => {
				writing.resolve();
				await released.promise;
			};
			const pending = editor.save.flush();
			await writing.promise;
			if (action === "switch") {
				await editor.project.loadProject({ id: "second" });
			} else {
				editor.project.closeProject();
			}
			released.resolve();
			await pending;
			expect(editor.project.getActiveOrNull()?.metadata.id).toBe(
				action === "switch" ? "second" : undefined,
			);
		},
	);

	test("SaveManager.flush() coalesces concurrent calls when idle or during autosave and recovers from sync throws", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;

		let saveManager: SaveManager | null = null;
		try {
			syncEditorWorkspaceTarget({ kind: "guest", viewKey: GUEST_WORKSPACE_KEY });
			const editor = EditorCore.getInstance();
			await ensureGuestEntryProject();
			await editor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });

			saveManager = new SaveManager({ editor, debounceMs: 5 });

			let saveCalls = 0;
			let gate: {
				started: Promise<void>;
				done: Promise<void>;
				resolveStart: () => void;
			} | null = null;
			const armGate = () => {
				let resolveStart!: () => void;
				let release!: () => void;
				const started = new Promise<void>((resolve) => {
					resolveStart = resolve;
				});
				const done = new Promise<void>((resolve) => {
					release = resolve;
				});
				gate = { started, done, resolveStart };
				return { started, release };
			};

			const origSaveCurrent = editor.project.saveCurrentProject.bind(
				editor.project,
			);
			let syncThrowOnce = false;
			editor.project.saveCurrentProject = (() => {
				if (syncThrowOnce) {
					syncThrowOnce = false;
					throw new Error("Simulated synchronous saveCurrentProject throw");
				}
				saveCalls += 1;
				const activeGate = gate;
				if (!activeGate) {
					return origSaveCurrent();
				}
				gate = null;
				return (async () => {
					activeGate.resolveStart();
					await activeGate.done;
					return origSaveCurrent();
				})();
			}) as typeof editor.project.saveCurrentProject;

			// 1. Concurrent flush() when idle -> only 1 save runs, both settle with isDirty === false.
			const gate1 = armGate();
			const idleP1 = saveManager.flush();
			const idleP2 = saveManager.flush();
			await gate1.started;
			expect(saveCalls).toBe(1);
			gate1.release();
			await Promise.all([idleP1, idleP2]);
			expect(saveCalls).toBe(1);
			expect(saveManager.getIsDirty()).toBe(false);

			// 2. Autosave in flight (no mid-save edit) + 2 concurrent flush() calls -> wait for autosave only.
			saveCalls = 0;
			const gateAutoClean = armGate();
			saveManager.markDirty();
			await gateAutoClean.started;
			let cleanP2Settled = false;
			let cleanP3Settled = false;
			const cleanP2 = saveManager.flush().then(() => {
				cleanP2Settled = true;
			});
			const cleanP3 = saveManager.flush().then(() => {
				cleanP3Settled = true;
			});
			await Promise.resolve();
			expect(cleanP2Settled).toBe(false);
			expect(cleanP3Settled).toBe(false);
			gateAutoClean.release();
			await Promise.all([cleanP2, cleanP3]);
			expect(saveCalls).toBe(1);
			expect(saveManager.getIsDirty()).toBe(false);

			// 3. Autosave in flight + mid-save edit + 2 concurrent flush() calls -> neither resolves until follow-up save finishes.
			saveCalls = 0;
			const gateRun0 = armGate();
			saveManager.markDirty();
			await gateRun0.started;
			saveManager.markDirty(); // edit arrives during run0
			let editP2Settled = false;
			let editP3Settled = false;
			const editP2 = saveManager.flush().then(() => {
				editP2Settled = true;
			});
			const editP3 = saveManager.flush().then(() => {
				editP3Settled = true;
			});
			const gateRun1 = armGate();
			gateRun0.release();
			await gateRun1.started;
			await Promise.resolve();
			await Promise.resolve();
			expect(saveCalls).toBe(2);
			expect(editP2Settled).toBe(false);
			expect(editP3Settled).toBe(false);
			gateRun1.release();
			await Promise.all([editP2, editP3]);
			expect(saveCalls).toBe(2);
			expect(saveManager.getIsDirty()).toBe(false);

			// 4. Synchronous throw in saveCurrentProject does not leave activeSavePromise wedged.
			syncThrowOnce = true;
			await expect(saveManager.flush()).rejects.toThrow(
				"Simulated synchronous saveCurrentProject throw",
			);
			expect(saveManager.getIsDirty()).toBe(true);
			await saveManager.flush();
			expect(saveManager.getIsDirty()).toBe(false);
		} finally {
			saveManager?.stop();
			globalThis.indexedDB = originalIndexedDB;
		}
	});

	test("stale Open in My Projects toast action refuses to switch after account changes from Alice to Bob", async () => {
		const originalIndexedDB = globalThis.indexedDB;
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:stale-toast-url";
		URL.revokeObjectURL = () => {};
		const mockWindow = makeMockWindow(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: mockWindow,
		});

		let capturedActionOnClick: (() => void) | null = null;
		const toastSuccessSpy = spyOn(toast, "success").mockImplementation(
			((_message: unknown, options?: { action?: { onClick?: () => void } }) => {
				if (typeof options?.action?.onClick === "function") {
					capturedActionOnClick = options.action.onClick;
				}
				return "toast-id";
			}) as typeof toast.success,
		);
		const toastErrorSpy = spyOn(toast, "error").mockImplementation(
			(() => "error-toast-id") as typeof toast.error,
		);

		try {
			let latestWorkspaceCtx: OpenCutWorkspaceContextValue | null = null;
			function FakeWorkspace({
				workspaceKey,
				isGuest,
			}: {
				workspaceKey: string;
				isGuest: boolean;
			}) {
				latestWorkspaceCtx = useOpenCutWorkspace();
				EditorCore.getInstance();
				return <div data-key={workspaceKey} data-guest={String(isGuest)} />;
			}

			const render = (state: NimiShellState) =>
				renderToStaticMarkup(
					<NimiShellProvider value={state}>
						<OpenCutWorkspaceGate
							allowGuest
							renderWorkspace={(workspaceKey, { isGuest }) => (
								<FakeWorkspace
									key={workspaceKey}
									workspaceKey={workspaceKey}
									isGuest={isGuest}
								/>
							)}
							renderWaiting={() => <div data-waiting="true" />}
						/>
					</NimiShellProvider>,
				);

			render(makeShellState(makeSnapshot({ status: "signed-out" }, null), null));
			const guestEditor = EditorCore.peekInstance()!;
			await ensureGuestEntryProject();
			await guestEditor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });

			// Alice signs in and saves a copy to Alice's My Projects.
			const accountA = createMockNimiScope("web-acct-a-toast");
			const aliceState = makeShellState(
				{
					...makeSnapshot(
						{
							status: "signed-in",
							user: { displayName: "Alice", handle: "@alice", avatarUrl: null },
							viewKey: "identity-a",
							signal: new AbortController().signal,
						},
						accountA.scope,
					),
					view: { viewKey: "web-view-a", scope: accountA.scope },
				},
				accountA.scope,
			);
			render(aliceState);

			const aliceCopy =
				await latestWorkspaceCtx!.saveGuestProjectCopyToPersonal();
			expect(aliceCopy).not.toBeNull();
			expect(capturedActionOnClick).not.toBeNull();
			expect(toastErrorSpy).not.toHaveBeenCalled();

			// Before the toast dismisses, Bob becomes the active signed-in identity
			// (intentionally NOT aborting accountA so only the live identity guard can block switching).
			const accountB = createMockNimiScope("web-acct-b-toast");
			const bobState = makeShellState(
				{
					...makeSnapshot(
						{
							status: "signed-in",
							user: { displayName: "Bob", handle: "@bob", avatarUrl: null },
							viewKey: "identity-b",
							signal: new AbortController().signal,
						},
						accountB.scope,
					),
					view: { viewKey: "web-view-b", scope: accountB.scope },
				},
				accountB.scope,
			);
			render(bobState);
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(latestWorkspaceCtx!.connectedScope).toBe(accountB.scope);

			// Clicking Alice's stale toast action MUST hit the identity guard,
			// report "Signed-in account changed", and keep Bob in guest workspace!
			capturedActionOnClick!();
			await Promise.resolve();
			expect(toastErrorSpy).toHaveBeenCalledTimes(1);
			expect(toastErrorSpy.mock.calls[0]?.[0]).toBe("Signed-in account changed");
			const afterStaleClickHtml = render(bobState);
			expect(afterStaleClickHtml).toContain(`data-key="${GUEST_WORKSPACE_KEY}"`);
			expect(afterStaleClickHtml).toContain('data-guest="true"');
			expect(EditorCore.peekInstance()).toBe(guestEditor);
			expect(storageService.isGuestMode()).toBe(true);
			expect(mockWindow.location.hash).toBe(`#/editor/${GUEST_SAMPLE_PROJECT_ID}`);
		} finally {
			toastSuccessSpy.mockRestore();
			toastErrorSpy.mockRestore();
			globalThis.indexedDB = originalIndexedDB;
		}
	});
});
