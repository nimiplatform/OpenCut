import { afterEach, describe, expect, test } from "bun:test";
import type { MediaAsset } from "@/media/types";
import { isNimiStorageNotFoundError } from "@/services/storage/nimi-adapter";
import {
	NimiStorageAbortedError,
	NimiStorageUnavailableError,
	StorageService,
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

	afterEach(() => {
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
});
