import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
	NimiAppScope,
	NimiAppSessionSnapshot,
} from "@nimiplatform/app-shell";
import { EditorCore } from "@/core";
import { NimiShellProvider, type NimiShellState } from "@/nimi/shell-context";
import {
	OpenCutWorkspaceGate,
	syncEditorWorkspaceScope,
	teardownActiveEditorCore,
} from "@/nimi/workspace-scope";
import { storageService } from "@/services/storage/service";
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
		webView: scope ? { viewKey: scope.viewKey, scope } : null,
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
		viewKey: scope?.viewKey ?? "pending",
	};
}

describe("OpenCut workspace scope transitions & EditorCore singleton isolation", () => {
	afterEach(() => {
		syncEditorWorkspaceScope(null);
	});

	test("does not mount workspace or instantiate EditorCore while checking, signed-out, or missing scope", () => {
		let workspaceMounted = false;

		const renderGate = (state: NimiShellState) =>
			renderToStaticMarkup(
				<NimiShellProvider value={state}>
					<OpenCutWorkspaceGate
						renderWorkspace={() => {
							workspaceMounted = true;
							EditorCore.getInstance();
							return <div>workspace</div>;
						}}
						renderWaiting={(snapshot) => (
							<div data-waiting={snapshot.identity.status}>waiting</div>
						)}
					/>
				</NimiShellProvider>,
			);

		// checking
		const checkingHtml = renderGate(
			makeShellState(makeSnapshot({ status: "checking" }, null), null),
		);
		expect(checkingHtml).toContain("data-waiting=\"checking\"");
		expect(workspaceMounted).toBe(false);
		expect(EditorCore.peekInstance()).toBeNull();

		// signed-out
		const signedOutHtml = renderGate(
			makeShellState(makeSnapshot({ status: "signed-out" }, null), null),
		);
		expect(signedOutHtml).toContain("data-waiting=\"signed-out\"");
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
		);
		expect(disconnectedHtml).toContain("waiting");
		expect(workspaceMounted).toBe(false);
		expect(EditorCore.peekInstance()).toBeNull();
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
				webView: admitted ? { viewKey: "web-1", scope } : null,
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

		expect(render(null, false)).toContain("waiting");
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

		// Step 3: scopeB -> null (sign-out) tears down editorB synchronously.
		const signedOutState = makeShellState(
			makeSnapshot({ status: "signed-out" }, null),
			null,
		);
		renderToStaticMarkup(
			<NimiShellProvider value={signedOutState}>
				<OpenCutWorkspaceGate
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
});
