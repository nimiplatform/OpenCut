import type { NimiAppScope } from "@nimiplatform/app-shell";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/media/types";
import type { TProject } from "@/project/types";
import { StorageQuotaExceededError } from "@/services/storage/quota";
import {
	NimiStorageAbortedError,
	StorageService,
	storageService,
} from "@/services/storage/service";
import { getProjectDurationFromScenes } from "@/timeline/scenes";
import { generateUUID } from "@/utils/id";

export interface CopyGuestProjectOptions {
	readonly scope: NimiAppScope;
	readonly projectId: string;
	readonly editor?: EditorCore | null;
	readonly createTargetStorage?: () => StorageService;
}

export interface CopyGuestProjectResult {
	readonly projectId: string;
	readonly projectName: string;
	readonly copiedMediaCount: number;
}

function revokeTemporaryUrls(urls: readonly string[]): void {
	if (typeof URL.revokeObjectURL !== "function") return;
	for (const url of urls) {
		try {
			URL.revokeObjectURL(url);
		} catch {
			// Ignore cleanup errors for synthetic test URLs.
		}
	}
}

async function resolveGuestProjectForCopy({
	projectId,
	editor,
}: {
	projectId: string;
	editor?: EditorCore | null;
}): Promise<TProject> {
	const active = editor?.project.getActiveOrNull() ?? null;
	if (editor && active && active.metadata.id === projectId) {
		if (editor.save.getIsDirty()) {
			try {
				await editor.save.flush();
			} catch (error) {
				console.error(
					"Failed to flush local guest edits before copying to My Projects:",
					error,
				);
			}
		}
		const liveActive = editor.project.getActiveOrNull() ?? active;
		const liveScenes = editor.scenes.getScenes();
		const scenes = liveScenes.length > 0 ? liveScenes : liveActive.scenes;
		return {
			...liveActive,
			scenes,
			metadata: {
				...liveActive.metadata,
				duration: getProjectDurationFromScenes({ scenes }),
			},
		};
	}

	const loaded = await storageService.loadProject({ id: projectId });
	if (!loaded) {
		throw new Error(`Guest project "${projectId}" was not found.`);
	}
	return loaded.project;
}

/**
 * Explicitly copies a browser-local guest project (timeline, scenes, settings,
 * captions, and all binary media assets) into the signed-in user's personal
 * Nimi Runtime storage under a fresh project ID.
 *
 * - Never mutates the active guest `storageService` binding or guest data.
 * - Writes media assets before the project document and rolls back best-effort
 *   on failure so partial copies do not pollute personal storage.
 */
export async function copyGuestProjectToNimiScope({
	scope,
	projectId,
	editor = null,
	createTargetStorage,
}: CopyGuestProjectOptions): Promise<CopyGuestProjectResult> {
	if (!storageService.isGuestMode()) {
		throw new Error(
			"Only browser-local guest projects can be copied to My Projects.",
		);
	}
	if (scope.signal.aborted) {
		throw new NimiStorageAbortedError();
	}

	const sourceProject = await resolveGuestProjectForCopy({ projectId, editor });
	if (!storageService.isGuestMode()) {
		throw new Error("Guest workspace is no longer active.");
	}
	if (scope.signal.aborted) {
		throw new NimiStorageAbortedError();
	}

	const storedMediaAssets = await storageService.loadAllMediaAssets({
		projectId,
	});
	const temporaryBlobUrls = storedMediaAssets
		.map((asset) => asset.url)
		.filter(
			(url): url is string =>
				typeof url === "string" && url.startsWith("blob:"),
		);

	const targetStorage = createTargetStorage
		? createTargetStorage()
		: new StorageService();
	const newProjectId = generateUUID();

	try {
		if (!storageService.isGuestMode()) {
			throw new Error("Guest workspace is no longer active.");
		}
		if (scope.signal.aborted) {
			throw new NimiStorageAbortedError();
		}

		const mediaById = new Map<string, MediaAsset>();
		for (const asset of storedMediaAssets) {
			mediaById.set(asset.id, asset);
		}
		const active = editor?.project.getActiveOrNull() ?? null;
		if (editor && active && active.metadata.id === projectId) {
			for (const asset of editor.media.getAssets()) {
				if (!mediaById.has(asset.id)) {
					mediaById.set(asset.id, asset);
				}
			}
		}
		const mediaAssets = [...mediaById.values()];

		targetStorage.setNimiScope(scope);
		await targetStorage.ensureMigrations();

		// Write binary media + metadata before the project record so a failed
		// copy never surfaces a broken project entry in personal storage.
		for (const mediaAsset of mediaAssets) {
			if (scope.signal.aborted) {
				throw new NimiStorageAbortedError();
			}
			const capacity = await targetStorage.canStoreFile({
				size: mediaAsset.file.size,
			});
			if (!capacity.canStore) {
				throw new StorageQuotaExceededError({
					requiredBytes: mediaAsset.file.size,
				});
			}
			await targetStorage.saveMediaAsset({
				projectId: newProjectId,
				mediaAsset,
			});
		}

		if (scope.signal.aborted) {
			throw new NimiStorageAbortedError();
		}

		const now = new Date();
		const copiedProject: TProject = {
			...sourceProject,
			metadata: {
				...sourceProject.metadata,
				id: newProjectId,
				duration:
					sourceProject.metadata.duration ??
					getProjectDurationFromScenes({ scenes: sourceProject.scenes }),
				createdAt: now,
				updatedAt: now,
			},
		};

		await targetStorage.saveProject({ project: copiedProject });
		if (scope.signal.aborted) {
			throw new NimiStorageAbortedError();
		}

		return {
			projectId: newProjectId,
			projectName: copiedProject.metadata.name,
			copiedMediaCount: mediaAssets.length,
		};
	} catch (error) {
		if (!scope.signal.aborted && targetStorage.hasActiveScope()) {
			await Promise.allSettled([
				targetStorage.deleteProjectMedia({ projectId: newProjectId }),
				targetStorage.deleteProject({ id: newProjectId }),
			]);
		}
		throw error;
	} finally {
		targetStorage.setNimiScope(null);
		revokeTemporaryUrls(temporaryBlobUrls);
	}
}
