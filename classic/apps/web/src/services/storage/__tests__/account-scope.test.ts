import { afterEach, describe, expect, test } from "bun:test";
import { EditorCore } from "@/core";
import type { MediaAsset } from "@/media/types";
import { timelineHasAudio } from "@/media/audio";
import { ensureGuestEntryProject } from "@/nimi/guest-sample";
import {
	GUEST_SAMPLE_PROJECT_ID,
	teardownActiveEditorCore,
} from "@/nimi/workspace-scope";
import type { TextElement } from "@/timeline";
import { isNimiStorageNotFoundError } from "@/services/storage/nimi-adapter";
import {
	NimiStorageAbortedError,
	NimiStorageUnavailableError,
	StorageService,
	storageService,
} from "@/services/storage/service";
import {
	createMockNimiScope,
	makeSampleProject,
} from "./mock-nimi-storage";

describe("StorageService Nimi Runtime-mediated storage", () => {
	const originalIndexedDB = globalThis.indexedDB;
	const originalCreateObjectURL = URL.createObjectURL;

	test("recognizes the native bridge's missing entry without hiding other failures", () => {
		expect(isNimiStorageNotFoundError(new Error("not-found"))).toBe(true);
		expect(isNimiStorageNotFoundError(new Error("permission-denied"))).toBe(false);
	});

	afterEach(async () => {
		teardownActiveEditorCore();
		if (storageService.isGuestMode()) {
			await storageService.deleteProjectMedia({ projectId: GUEST_SAMPLE_PROJECT_ID });
			await storageService.clearAllData();
		}
		storageService.setNimiScope(null);
		globalThis.indexedDB = originalIndexedDB;
		URL.createObjectURL = originalCreateObjectURL;
	});

	test("fails closed when scope is null or aborted without touching IndexedDB or OPFS", async () => {
		let indexedDBTouched = false;
		globalThis.indexedDB = {
			open: () => {
				indexedDBTouched = true;
				throw new Error("IndexedDB must not be opened in Nimi storage mode");
			},
			deleteDatabase: () => {
				indexedDBTouched = true;
				throw new Error("IndexedDB must not be deleted in Nimi storage mode");
			},
		} as unknown as IDBFactory;

		const service = new StorageService();
		expect(service.getNimiScope()).toBeNull();
		expect(service.isFullySupported()).toBe(false);

		await expect(service.loadAllProjectsMetadata()).rejects.toBeInstanceOf(
			NimiStorageUnavailableError,
		);
		await expect(
			service.saveProject({ project: makeSampleProject("p1", "Blocked") }),
		).rejects.toBeInstanceOf(NimiStorageUnavailableError);
		await expect(service.loadSavedSounds()).rejects.toBeInstanceOf(
			NimiStorageUnavailableError,
		);

		const abortedBackend = createMockNimiScope("desktop-view-aborted");
		service.setNimiScope(abortedBackend.scope);
		abortedBackend.controller.abort();

		expect(service.isFullySupported()).toBe(false);
		await expect(service.loadAllProjectsMetadata()).rejects.toBeInstanceOf(
			NimiStorageAbortedError,
		);
		expect(indexedDBTouched).toBe(false);
	});

	test("isolates Desktop accounts WITHOUT accountId via separate scope.client.storage instances", async () => {
		let indexedDBTouched = false;
		globalThis.indexedDB = {
			open: () => {
				indexedDBTouched = true;
				throw new Error("IndexedDB must not be opened");
			},
			deleteDatabase: () => {
				indexedDBTouched = true;
				throw new Error("IndexedDB must not be deleted");
			},
		} as unknown as IDBFactory;

		const service = new StorageService();
		// Both scopes represent Desktop sessions (no identity.user.accountId needed at all).
		const accountA = createMockNimiScope("desktop-session-1");
		const accountB = createMockNimiScope("desktop-session-2");

		service.setNimiScope(accountA.scope);
		expect(service.isFullySupported()).toBe(true);
		await service.saveProject({
			project: makeSampleProject("shared-id", "Alice Desktop Project"),
		});
		await service.saveSoundEffect({
			soundEffect: {
				id: 101,
				name: "Alice Whoosh",
				description: "whoosh",
				url: "https://example.com/101",
				previewUrl: "https://example.com/101.mp3",
				downloadUrl: "https://example.com/101.wav",
				duration: 2.5,
				filesize: 1024,
				type: "wav",
				channels: 2,
				bitrate: 128,
				bitdepth: 16,
				samplerate: 44100,
				username: "alice",
				tags: ["sfx"],
				license: "CC0",
				created: "2026-01-01",
				downloads: 1,
				rating: 5,
				ratingCount: 1,
			},
		});

		const aliceProjects = await service.loadAllProjectsMetadata();
		expect(aliceProjects.map((p) => p.name)).toEqual(["Alice Desktop Project"]);
		expect((await service.loadSavedSounds()).sounds.map((s) => s.name)).toEqual([
			"Alice Whoosh",
		]);

		// Switch to Account B: Account B sees zero Alice data.
		service.setNimiScope(accountB.scope);
		expect(await service.loadAllProjectsMetadata()).toEqual([]);
		expect((await service.loadSavedSounds()).sounds).toEqual([]);

		await service.saveProject({
			project: makeSampleProject("shared-id", "Bob Desktop Project"),
		});
		expect((await service.loadAllProjectsMetadata()).map((p) => p.name)).toEqual([
			"Bob Desktop Project",
		]);

		// Switch back to Account A: Alice's data is untouched.
		service.setNimiScope(accountA.scope);
		const reloadedAlice = await service.loadProject({ id: "shared-id" });
		expect(reloadedAlice?.project.metadata.name).toBe("Alice Desktop Project");
		expect(indexedDBTouched).toBe(false);
	});

	test("round-trips projects (including >256 KiB payload) and binary media assets over scope.client.storage", async () => {
		URL.createObjectURL = () => "blob:mock-media-url";
		const service = new StorageService();
		const backend = createMockNimiScope("account-roundtrip");
		service.setNimiScope(backend.scope);

		// Oversized project (> 256 KiB thumbnail) transparently spills to storage.assets.
		const largeThumbnail = `data:image/jpeg;base64,${"A".repeat(300 * 1024)}`;
		const project = makeSampleProject("proj-media", "Large Cut", {
			metadata: {
				id: "proj-media",
				name: "Large Cut",
				thumbnail: largeThumbnail,
				duration: 2400,
				createdAt: new Date("2026-06-01T12:00:00.000Z"),
				updatedAt: new Date("2026-06-01T12:05:00.000Z"),
			},
		});
		await service.saveProject({ project });
		const loadedProject = await service.loadProject({ id: "proj-media" });
		expect(loadedProject?.project.metadata.name).toBe("Large Cut");
		expect(loadedProject?.project.metadata.thumbnail).toBe(largeThumbnail);

		// Binary media asset with parameterized MIME type (`audio/webm; codecs=opus`).
		const payloadBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
		const mediaFile = new File([payloadBytes], "voiceover.webm", {
			type: "audio/webm; codecs=opus",
			lastModified: 1717243200000,
		});
		const asset: MediaAsset = {
			id: "asset-1",
			name: "voiceover.webm",
			type: "audio",
			file: mediaFile,
			url: "blob:initial",
			duration: 4.2,
		};
		await service.saveMediaAsset({ projectId: "proj-media", mediaAsset: asset });

		const loadedAssets = await service.loadAllMediaAssets({
			projectId: "proj-media",
		});
		expect(loadedAssets).toHaveLength(1);
		expect(loadedAssets[0].id).toBe("asset-1");
		expect(loadedAssets[0].name).toBe("voiceover.webm");
		expect(loadedAssets[0].file.type).toBe("audio/webm");
		expect(new Uint8Array(await loadedAssets[0].file.arrayBuffer())).toEqual(
			payloadBytes,
		);
		expect(await service.getProjectStorageInfo({ projectId: "proj-media" })).toEqual({
			mediaItems: 1,
		});

		await service.deleteMediaAsset({ projectId: "proj-media", id: "asset-1" });
		expect(await service.loadMediaAsset({ projectId: "proj-media", id: "asset-1" })).toBeNull();
		expect(await service.getProjectStorageInfo({ projectId: "proj-media" })).toEqual({
			mediaItems: 0,
		});

		await service.deleteProject({ id: "proj-media" });
		expect(await service.loadProject({ id: "proj-media" })).toBeNull();
	});

	test("aborts stale in-flight writes on scope switch so Account A never writes into Account B", async () => {
		const service = new StorageService();
		const accountA = createMockNimiScope("acct-a-race");
		const accountB = createMockNimiScope("acct-b-race");

		let releaseWrite!: () => void;
		let writeStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			writeStarted = resolve;
		});
		accountA.writeJsonHook = async () => {
			writeStarted();
			await new Promise<void>((resolve) => {
				releaseWrite = resolve;
			});
		};

		service.setNimiScope(accountA.scope);
		const inFlightSave = service.saveProject({
			project: makeSampleProject("p-race", "Account A In-Flight"),
		});
		await startedPromise;

		// Switch to Account B and abort Account A while Account A's save is in flight.
		accountA.controller.abort();
		service.setNimiScope(accountB.scope);
		releaseWrite();

		await expect(inFlightSave).rejects.toThrow();

		// Account B's storage must remain completely clean.
		expect(accountB.jsonFiles.size).toBe(0);
		expect(accountB.assetFiles.size).toBe(0);
		expect(await service.loadAllProjectsMetadata()).toEqual([]);
	});

	test("isolates guest local projects & media from signed-in Nimi Runtime storage without auto-migration", async () => {
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:guest-mock-url";

		const service = new StorageService();
		const accountA = createMockNimiScope("acct-a-guest-isolation");

		service.setGuestMode(true);
		expect(service.isGuestMode()).toBe(true);
		expect(service.getNimiScope()).toBeNull();
		expect(service.isFullySupported()).toBe(true);

		await service.saveProject({
			project: makeSampleProject("guest-draft", "Guest Local Cut"),
		});
		const guestFile = new File([new Uint8Array([1, 2, 3, 4])], "clip.wav", {
			type: "audio/wav",
		});
		await service.saveMediaAsset({
			projectId: "guest-draft",
			mediaAsset: {
				id: "guest-asset-1",
				name: "clip.wav",
				type: "audio",
				file: guestFile,
				url: "blob:init",
				duration: 2,
			},
		});

		expect((await service.loadAllProjectsMetadata()).map((p) => p.name)).toEqual([
			"Guest Local Cut",
		]);
		expect(await service.loadAllMediaAssets({ projectId: "guest-draft" })).toHaveLength(1);

		// Sign in to Account A: guest drafts must NOT appear or auto-migrate into Account A.
		service.setNimiScope(accountA.scope);
		expect(service.isGuestMode()).toBe(false);
		expect(await service.loadAllProjectsMetadata()).toEqual([]);
		expect(accountA.jsonFiles.size).toBe(0);
		expect(accountA.assetFiles.size).toBe(0);

		await service.saveProject({
			project: makeSampleProject("private-proj", "Alice Private Cut"),
		});
		expect((await service.loadAllProjectsMetadata()).map((p) => p.name)).toEqual([
			"Alice Private Cut",
		]);

		// Switch back to guest mode: Alice's private project is completely invisible, guest draft is preserved.
		service.setGuestMode(true);
		expect((await service.loadAllProjectsMetadata()).map((p) => p.name)).toEqual([
			"Guest Local Cut",
		]);
		expect(await service.loadProject({ id: "private-proj" })).toBeNull();

		// Explicit fail-closed detach clears guest mode too.
		service.setNimiScope(null);
		expect(service.isGuestMode()).toBe(false);
		expect(service.isFullySupported()).toBe(false);
		await expect(service.loadAllProjectsMetadata()).rejects.toBeInstanceOf(
			NimiStorageUnavailableError,
		);
	});

	test("seeds a real editable guest sample project with visual clips, WAV audio, and captions only in guest mode", async () => {
		globalThis.indexedDB = undefined as unknown as IDBFactory;
		URL.createObjectURL = () => "blob:sample-url";

		// Refuses to seed into an authenticated account!
		const accountA = createMockNimiScope("acct-a-no-seed");
		storageService.setNimiScope(accountA.scope);
		expect(await ensureGuestEntryProject()).toBeNull();
		expect(accountA.jsonFiles.size).toBe(0);
		expect(accountA.assetFiles.size).toBe(0);

		// Seeds once in guest mode with real Classic scenes, media assets, audio, and captions.
		storageService.setGuestMode(true);
		const seededId = await ensureGuestEntryProject();
		expect(seededId).toBe(GUEST_SAMPLE_PROJECT_ID);

		const loaded = await storageService.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });
		expect(loaded).not.toBeNull();
		const project = loaded!.project;
		expect(project.metadata.name).toBe("Sample Cut");
		expect(project.scenes).toHaveLength(1);
		const mainScene = project.scenes[0];
		expect(mainScene.tracks.main.elements).toHaveLength(2);
		expect(mainScene.tracks.audio).toHaveLength(1);
		expect(mainScene.tracks.overlay).toHaveLength(1);
		expect(mainScene.tracks.overlay[0].type).toBe("text");
		expect(mainScene.tracks.overlay[0].elements).toHaveLength(2);

		const loadedAssets = await storageService.loadAllMediaAssets({
			projectId: GUEST_SAMPLE_PROJECT_ID,
		});
		expect(loadedAssets).toHaveLength(3);
		expect(
			timelineHasAudio({
				tracks: mainScene.tracks,
				mediaAssets: loadedAssets,
			}),
		).toBe(true);

		// Load into real EditorCore, edit timeline (delete second clip & edit caption text), save, and reload!
		const editor = EditorCore.getInstance();
		await editor.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });
		const initialDuration = editor.timeline.getTotalDuration();
		expect(initialDuration).toBeGreaterThan(0);

		const activeScene = editor.scenes.getActiveScene();
		const mainTrackId = activeScene.tracks.main.id;
		const secondClipId = activeScene.tracks.main.elements[1].id;
		const captionTrack = activeScene.tracks.overlay[0];
		const firstCaptionId = captionTrack.elements[0].id;

		editor.timeline.deleteElements({
			elements: [{ trackId: mainTrackId, elementId: secondClipId }],
		});
		editor.timeline.updateElements({
			updates: [
				{
					trackId: captionTrack.id,
					elementId: firstCaptionId,
					patch: { params: { content: "Trimmed guest cut" } },
				},
			],
		});
		await editor.save.flush();
		teardownActiveEditorCore(editor);

		// Reopen in a fresh EditorCore: edits & shorter main track persist in guest local storage.
		const reopened = EditorCore.getInstance();
		await reopened.project.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });
		const reopenedScene = reopened.scenes.getActiveScene();
		expect(reopenedScene.tracks.main.elements).toHaveLength(1);
		const reopenedCaption = reopenedScene.tracks.overlay[0].elements[0] as TextElement;
		expect(reopenedCaption.params.content).toBe("Trimmed guest cut");

		// Subsequent ensureGuestEntryProject returns the edited guest project without overwriting it.
		const secondId = await ensureGuestEntryProject();
		expect(secondId).toBe(GUEST_SAMPLE_PROJECT_ID);
		const reloaded = await storageService.loadProject({ id: GUEST_SAMPLE_PROJECT_ID });
		expect(reloaded?.project.scenes[0].tracks.main.elements).toHaveLength(1);
	});
});
