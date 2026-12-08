import type { NimiAppScope } from "@nimiplatform/app-shell";
import type { TProject, TProjectMetadata } from "@/project/types";
import { getProjectDurationFromScenes } from "@/timeline/scenes";
import type { MediaAsset } from "@/media/types";
import {
	NimiStorageAbortedError,
	NimiStorageJsonAdapter,
	NimiStorageMediaAdapter,
	NimiStorageUnavailableError,
	encodeNimiStorageSegment,
} from "./nimi-adapter";
import {
	type StorageCapacityCheckResult,
	StorageQuotaExceededError,
	isStorageQuotaExceededError,
} from "./quota";
import type {
	MediaAssetData,
	SerializedProject,
	SerializedScene,
} from "./types";
import type { SavedSoundsData, SavedSound, SoundEffect } from "@/sounds/types";
import {
	migrations,
	runStorageMigrations,
	type MigrationProgress,
	type MigrationProjectsAdapter,
} from "@/services/storage/migrations";
import type { Bookmark, SceneTracks, TScene } from "@/timeline";
import { roundMediaTime } from "@/wasm";

const NIMI_MAX_ASSET_BYTES = 8 * 1024 * 1024 * 1024;

function normalizeBookmarks({ raw }: { raw: unknown }): Bookmark[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.map((item): Bookmark | null => {
			if (typeof item === "number") {
				return { time: roundMediaTime({ time: item }) };
			}
			const obj = item as Record<string, unknown>;
			if (
				typeof obj !== "object" ||
				obj === null ||
				typeof obj.time !== "number"
			) {
				return null;
			}
			return {
				time: roundMediaTime({ time: obj.time }),
				...(typeof obj.note === "string" && { note: obj.note }),
				...(typeof obj.color === "string" && { color: obj.color }),
				...(typeof obj.duration === "number" && {
					duration: roundMediaTime({ time: obj.duration }),
				}),
			};
		})
		.filter((b): b is Bookmark => b !== null);
}

interface ActiveScopeBinding {
	readonly scope: NimiAppScope;
	readonly generation: number;
	readonly projectsAdapter: NimiStorageJsonAdapter<SerializedProject>;
	readonly savedSoundsAdapter: NimiStorageJsonAdapter<SavedSoundsData>;
	readonly isCurrent: () => boolean;
	readonly assertCurrent: () => void;
}

class StorageService {
	private nimiScope: NimiAppScope | null = null;
	private scopeGeneration = 0;
	private projectsAdapter: NimiStorageJsonAdapter<SerializedProject> | null =
		null;
	private savedSoundsAdapter: NimiStorageJsonAdapter<SavedSoundsData> | null =
		null;
	private mediaAdapters = new Map<
		string,
		{
			mediaMetadataAdapter: NimiStorageJsonAdapter<MediaAssetData>;
			mediaAssetsAdapter: NimiStorageMediaAdapter;
		}
	>();
	private migrationsPromise: Promise<void> | null = null;

	setNimiScope(scope: NimiAppScope | null): void {
		if (scope === this.nimiScope) {
			return;
		}
		this.scopeGeneration += 1;
		this.nimiScope = scope;
		this.migrationsPromise = null;
		this.mediaAdapters.clear();

		if (!scope) {
			this.projectsAdapter = null;
			this.savedSoundsAdapter = null;
			return;
		}

		const generation = this.scopeGeneration;
		const isCurrent = () =>
			this.scopeGeneration === generation &&
			this.nimiScope === scope &&
			!scope.signal.aborted;

		this.projectsAdapter = new NimiStorageJsonAdapter<SerializedProject>({
			scope,
			namespace: "opencut/projects",
			isCurrent,
		});
		this.savedSoundsAdapter = new NimiStorageJsonAdapter<SavedSoundsData>({
			scope,
			namespace: "opencut/saved-sounds",
			isCurrent,
		});
	}

	getNimiScope(): NimiAppScope | null {
		return this.nimiScope;
	}

	hasActiveScope(): boolean {
		return this.nimiScope !== null && !this.nimiScope.signal.aborted;
	}

	private requireScopeBinding(): ActiveScopeBinding {
		const scope = this.nimiScope;
		if (!scope || !this.projectsAdapter || !this.savedSoundsAdapter) {
			throw new NimiStorageUnavailableError();
		}
		if (scope.signal.aborted) {
			throw new NimiStorageAbortedError();
		}
		const generation = this.scopeGeneration;
		const isCurrent = () =>
			this.scopeGeneration === generation &&
			this.nimiScope === scope &&
			!scope.signal.aborted;
		return {
			scope,
			generation,
			projectsAdapter: this.projectsAdapter,
			savedSoundsAdapter: this.savedSoundsAdapter,
			isCurrent,
			assertCurrent: () => {
				if (!isCurrent()) {
					throw new NimiStorageAbortedError();
				}
			},
		};
	}

	async ensureMigrations({
		onProgress,
	}: {
		onProgress?: (progress: MigrationProgress) => void;
	} = {}): Promise<void> {
		const binding = this.requireScopeBinding();
		if (this.migrationsPromise) {
			await this.migrationsPromise;
			binding.assertCurrent();
			return;
		}

		const run = runStorageMigrations({
			migrations,
			projectsAdapter:
				binding.projectsAdapter as unknown as MigrationProjectsAdapter,
			onProgress,
		})
			.then(() => undefined)
			.catch((error) => {
				if (this.scopeGeneration === binding.generation) {
					this.migrationsPromise = null;
				}
				throw error;
			});

		this.migrationsPromise = run;
		await run;
		binding.assertCurrent();
	}

	private getProjectMediaAdapters({
		projectId,
		binding,
	}: {
		projectId: string;
		binding: ActiveScopeBinding;
	}) {
		const existing = this.mediaAdapters.get(projectId);
		if (existing) {
			return existing;
		}
		const encodedProjectId = encodeNimiStorageSegment(projectId);
		const created = {
			mediaMetadataAdapter: new NimiStorageJsonAdapter<MediaAssetData>({
				scope: binding.scope,
				namespace: `opencut/media-meta/${encodedProjectId}`,
				isCurrent: binding.isCurrent,
			}),
			mediaAssetsAdapter: new NimiStorageMediaAdapter({
				scope: binding.scope,
				projectId,
				isCurrent: binding.isCurrent,
			}),
		};
		this.mediaAdapters.set(projectId, created);
		return created;
	}

	async canStoreFile({
		size,
	}: {
		size: number;
	}): Promise<StorageCapacityCheckResult> {
		this.requireScopeBinding();
		if (size > NIMI_MAX_ASSET_BYTES) {
			return {
				canStore: false,
				reason: "insufficient-space",
				availableBytes: NIMI_MAX_ASSET_BYTES,
			};
		}
		return {
			canStore: true,
			reason: "estimate-unavailable",
			availableBytes: null,
		};
	}

	isQuotaExceededError({ error }: { error: unknown }): boolean {
		return isStorageQuotaExceededError({ error });
	}

	private stripAudioBuffers({ tracks }: { tracks: SceneTracks }): SceneTracks {
		return {
			...tracks,
			audio: tracks.audio.map((track) => ({
				...track,
				elements: track.elements.map((element) => {
					const { buffer: _buffer, ...rest } = element;
					return rest;
				}),
			})),
		};
	}

	async saveProject({ project }: { project: TProject }): Promise<void> {
		const binding = this.requireScopeBinding();
		const duration =
			project.metadata.duration ??
			getProjectDurationFromScenes({ scenes: project.scenes });
		const serializedScenes: SerializedScene[] = project.scenes.map((scene) => ({
			id: scene.id,
			name: scene.name,
			isMain: scene.isMain,
			tracks: this.stripAudioBuffers({ tracks: scene.tracks }),
			bookmarks: scene.bookmarks,
			createdAt: scene.createdAt.toISOString(),
			updatedAt: scene.updatedAt.toISOString(),
		}));

		const serializedProject: SerializedProject = {
			metadata: {
				id: project.metadata.id,
				name: project.metadata.name,
				thumbnail: project.metadata.thumbnail,
				duration,
				createdAt: project.metadata.createdAt.toISOString(),
				updatedAt: project.metadata.updatedAt.toISOString(),
			},
			scenes: serializedScenes,
			currentSceneId: project.currentSceneId,
			settings: project.settings,
			version: project.version,
			timelineViewState: project.timelineViewState,
		};

		await binding.projectsAdapter.set({
			key: project.metadata.id,
			value: serializedProject,
		});
		binding.assertCurrent();
	}

	async loadProject({
		id,
	}: {
		id: string;
	}): Promise<{ project: TProject } | null> {
		const binding = this.requireScopeBinding();
		await this.ensureMigrations();
		binding.assertCurrent();
		const serializedProject = await binding.projectsAdapter.get(id);
		binding.assertCurrent();

		if (!serializedProject) return null;

		if (
			typeof serializedProject !== "object" ||
			serializedProject === null ||
			typeof serializedProject.metadata !== "object" ||
			serializedProject.metadata === null
		) {
			console.warn(
				"[storage] Skipping malformed project entry (missing metadata):",
				{ id, entry: serializedProject },
			);
			return null;
		}

		const scenes =
			serializedProject.scenes?.map((scene) => ({
				id: scene.id,
				name: scene.name,
				isMain: scene.isMain,
				tracks: scene.tracks,
				bookmarks: normalizeBookmarks({ raw: scene.bookmarks }),
				createdAt: new Date(scene.createdAt),
				updatedAt: new Date(scene.updatedAt),
			})) ?? [];

		const project: TProject = {
			metadata: {
				id: serializedProject.metadata.id,
				name: serializedProject.metadata.name,
				thumbnail: serializedProject.metadata.thumbnail,
				duration: roundMediaTime({
					time:
						serializedProject.metadata.duration ??
						getProjectDurationFromScenes({ scenes }),
				}),
				createdAt: new Date(serializedProject.metadata.createdAt),
				updatedAt: new Date(serializedProject.metadata.updatedAt),
			},
			scenes,
			currentSceneId: serializedProject.currentSceneId || "",
			settings: serializedProject.settings,
			version: serializedProject.version,
			timelineViewState: serializedProject.timelineViewState,
		};

		return { project };
	}

	async loadAllProjects(): Promise<TProject[]> {
		const binding = this.requireScopeBinding();
		const projectIds = await binding.projectsAdapter.list();
		binding.assertCurrent();
		const projects: TProject[] = [];

		for (const id of projectIds) {
			binding.assertCurrent();
			const result = await this.loadProject({ id });
			binding.assertCurrent();
			if (result?.project) {
				projects.push(result.project);
			}
		}

		return projects.sort(
			(a, b) => b.metadata.updatedAt.getTime() - a.metadata.updatedAt.getTime(),
		);
	}

	async loadAllProjectsMetadata(): Promise<TProjectMetadata[]> {
		const binding = this.requireScopeBinding();
		await this.ensureMigrations();
		binding.assertCurrent();
		const serializedProjects = await binding.projectsAdapter.getAll();
		binding.assertCurrent();

		const metadata: TProjectMetadata[] = [];
		for (const serializedProject of serializedProjects) {
			if (
				typeof serializedProject !== "object" ||
				serializedProject === null ||
				typeof serializedProject.metadata !== "object" ||
				serializedProject.metadata === null
			) {
				console.warn(
					"[storage] Skipping malformed project entry (missing metadata):",
					serializedProject,
				);
				continue;
			}

			metadata.push({
				id: serializedProject.metadata.id,
				name: serializedProject.metadata.name,
				thumbnail: serializedProject.metadata.thumbnail,
				duration: roundMediaTime({
					time:
						serializedProject.metadata.duration ??
						getProjectDurationFromScenes({
							scenes: (serializedProject.scenes ?? []) as unknown as TScene[],
						}),
				}),
				createdAt: new Date(serializedProject.metadata.createdAt),
				updatedAt: new Date(serializedProject.metadata.updatedAt),
			});
		}

		return metadata.sort(
			(a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
		);
	}

	async deleteProject({ id }: { id: string }): Promise<void> {
		const binding = this.requireScopeBinding();
		await binding.projectsAdapter.remove(id);
		binding.assertCurrent();
	}

	async saveMediaAsset({
		projectId,
		mediaAsset,
	}: {
		projectId: string;
		mediaAsset: MediaAsset;
	}): Promise<void> {
		const binding = this.requireScopeBinding();
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId, binding });

		const metadata: MediaAssetData = {
			id: mediaAsset.id,
			name: mediaAsset.name,
			type: mediaAsset.type,
			size: mediaAsset.file.size,
			lastModified: mediaAsset.file.lastModified,
			width: mediaAsset.width,
			height: mediaAsset.height,
			duration: mediaAsset.duration,
			thumbnailUrl: mediaAsset.thumbnailUrl,
			ephemeral: mediaAsset.ephemeral,
		};

		try {
			await mediaAssetsAdapter.set({
				key: mediaAsset.id,
				value: mediaAsset.file,
			});
			binding.assertCurrent();
			await mediaMetadataAdapter.set({
				key: mediaAsset.id,
				value: metadata,
			});
			binding.assertCurrent();
		} catch (error) {
			if (binding.isCurrent()) {
				try {
					await mediaAssetsAdapter.remove(mediaAsset.id);
				} catch {
					// Ignore cleanup failures so the original storage error is preserved.
				}
			}

			if (this.isQuotaExceededError({ error })) {
				throw new StorageQuotaExceededError({
					requiredBytes: mediaAsset.file.size,
				});
			}

			throw error;
		}
	}

	async loadMediaAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<MediaAsset | null> {
		const binding = this.requireScopeBinding();
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId, binding });

		const [rawFile, metadata] = await Promise.all([
			mediaAssetsAdapter.get(id),
			mediaMetadataAdapter.get(id),
		]);
		binding.assertCurrent();

		if (!rawFile || !metadata) return null;

		const file = new File([rawFile], metadata.name || rawFile.name, {
			type: rawFile.type,
			lastModified: metadata.lastModified,
		});

		let url: string;
		if (metadata.type === "image" && (!file.type || file.type === "")) {
			try {
				const text = await file.text();
				binding.assertCurrent();
				if (text.trim().startsWith("<svg")) {
					const svgBlob = new Blob([text], { type: "image/svg+xml" });
					url = URL.createObjectURL(svgBlob);
				} else {
					url = URL.createObjectURL(file);
				}
			} catch (error) {
				if (error instanceof NimiStorageAbortedError) throw error;
				url = URL.createObjectURL(file);
			}
		} else {
			url = URL.createObjectURL(file);
		}

		return {
			id: metadata.id,
			name: metadata.name,
			type: metadata.type,
			file,
			url,
			width: metadata.width,
			height: metadata.height,
			duration: metadata.duration,
			thumbnailUrl: metadata.thumbnailUrl,
			ephemeral: metadata.ephemeral,
		};
	}

	async loadAllMediaAssets({
		projectId,
	}: {
		projectId: string;
	}): Promise<MediaAsset[]> {
		const binding = this.requireScopeBinding();
		const { mediaMetadataAdapter } = this.getProjectMediaAdapters({
			projectId,
			binding,
		});

		const mediaIds = await mediaMetadataAdapter.list();
		binding.assertCurrent();
		const mediaItems: MediaAsset[] = [];

		for (const id of mediaIds) {
			binding.assertCurrent();
			const item = await this.loadMediaAsset({ projectId, id });
			binding.assertCurrent();
			if (item) {
				mediaItems.push(item);
			}
		}

		return mediaItems;
	}

	async deleteMediaAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<void> {
		const binding = this.requireScopeBinding();
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId, binding });

		await Promise.all([
			mediaAssetsAdapter.remove(id),
			mediaMetadataAdapter.remove(id),
		]);
		binding.assertCurrent();
	}

	async deleteProjectMedia({
		projectId,
	}: {
		projectId: string;
	}): Promise<void> {
		const binding = this.requireScopeBinding();
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId, binding });

		await Promise.all([
			mediaMetadataAdapter.clear(),
			mediaAssetsAdapter.clear(),
		]);
		binding.assertCurrent();
		this.mediaAdapters.delete(projectId);
	}

	async clearAllData(): Promise<void> {
		const binding = this.requireScopeBinding();
		await binding.projectsAdapter.clear();
		binding.assertCurrent();
	}

	async getStorageInfo(): Promise<{
		projects: number;
		isOPFSSupported: boolean;
		isIndexedDBSupported: boolean;
	}> {
		const binding = this.requireScopeBinding();
		const projectIds = await binding.projectsAdapter.list();
		binding.assertCurrent();

		return {
			projects: projectIds.length,
			isOPFSSupported: this.isOPFSSupported(),
			isIndexedDBSupported: this.isIndexedDBSupported(),
		};
	}

	async getProjectStorageInfo({ projectId }: { projectId: string }): Promise<{
		mediaItems: number;
	}> {
		const binding = this.requireScopeBinding();
		const { mediaMetadataAdapter } = this.getProjectMediaAdapters({
			projectId,
			binding,
		});

		const mediaIds = await mediaMetadataAdapter.list();
		binding.assertCurrent();

		return {
			mediaItems: mediaIds.length,
		};
	}

	async loadSavedSounds(): Promise<SavedSoundsData> {
		const binding = this.requireScopeBinding();
		try {
			const savedSoundsData =
				await binding.savedSoundsAdapter.get("user-sounds");
			binding.assertCurrent();
			return (
				savedSoundsData || {
					sounds: [],
					lastModified: new Date().toISOString(),
				}
			);
		} catch (error) {
			if (
				error instanceof NimiStorageAbortedError ||
				error instanceof NimiStorageUnavailableError
			) {
				throw error;
			}
			console.error("Failed to load saved sounds:", error);
			return { sounds: [], lastModified: new Date().toISOString() };
		}
	}

	async saveSoundEffect({
		soundEffect,
	}: {
		soundEffect: SoundEffect;
	}): Promise<void> {
		const binding = this.requireScopeBinding();
		try {
			const currentData = await this.loadSavedSounds();
			binding.assertCurrent();

			if (currentData.sounds.some((sound) => sound.id === soundEffect.id)) {
				return; // Already saved
			}

			const savedSound: SavedSound = {
				id: soundEffect.id,
				name: soundEffect.name,
				username: soundEffect.username,
				previewUrl: soundEffect.previewUrl,
				downloadUrl: soundEffect.downloadUrl,
				duration: soundEffect.duration,
				tags: soundEffect.tags,
				license: soundEffect.license,
				savedAt: new Date().toISOString(),
			};

			const updatedData: SavedSoundsData = {
				sounds: [...currentData.sounds, savedSound],
				lastModified: new Date().toISOString(),
			};

			await binding.savedSoundsAdapter.set({
				key: "user-sounds",
				value: updatedData,
			});
			binding.assertCurrent();
		} catch (error) {
			console.error("Failed to save sound effect:", error);
			throw error;
		}
	}

	async removeSavedSound({ soundId }: { soundId: number }): Promise<void> {
		const binding = this.requireScopeBinding();
		try {
			const currentData = await this.loadSavedSounds();
			binding.assertCurrent();

			const updatedData: SavedSoundsData = {
				sounds: currentData.sounds.filter((sound) => sound.id !== soundId),
				lastModified: new Date().toISOString(),
			};

			await binding.savedSoundsAdapter.set({
				key: "user-sounds",
				value: updatedData,
			});
			binding.assertCurrent();
		} catch (error) {
			console.error("Failed to remove saved sound:", error);
			throw error;
		}
	}

	async isSoundSaved({ soundId }: { soundId: number }): Promise<boolean> {
		const binding = this.requireScopeBinding();
		try {
			const currentData = await this.loadSavedSounds();
			binding.assertCurrent();
			return currentData.sounds.some((sound) => sound.id === soundId);
		} catch (error) {
			if (
				error instanceof NimiStorageAbortedError ||
				error instanceof NimiStorageUnavailableError
			) {
				throw error;
			}
			console.error("Failed to check if sound is saved:", error);
			return false;
		}
	}

	async clearSavedSounds(): Promise<void> {
		const binding = this.requireScopeBinding();
		try {
			await binding.savedSoundsAdapter.remove("user-sounds");
			binding.assertCurrent();
		} catch (error) {
			console.error("Failed to clear saved sounds:", error);
			throw error;
		}
	}

	isOPFSSupported(): boolean {
		return this.hasActiveScope();
	}

	isIndexedDBSupported(): boolean {
		return this.hasActiveScope();
	}

	isFullySupported(): boolean {
		return this.hasActiveScope();
	}
}

export const storageService = new StorageService();
export {
	StorageService,
	NimiStorageJsonAdapter,
	NimiStorageMediaAdapter,
	NimiStorageUnavailableError,
	NimiStorageAbortedError,
};
