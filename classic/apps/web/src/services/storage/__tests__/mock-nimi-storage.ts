import { createHash } from "node:crypto";
import type { NimiAppScope } from "@nimiplatform/app-shell";
import {
	createNimiAppRuntimeStorageClient,
	createNimiLocalAppAssetsClient,
} from "@nimiplatform/sdk/app";
import type { TProject } from "@/project/types";
import { CURRENT_PROJECT_VERSION } from "@/services/storage/migrations";
import { buildDefaultScene } from "@/timeline/scenes";

export interface MockTranscriptionPayload {
	readonly text: string;
	readonly language: string;
	readonly words: ReadonlyArray<{
		readonly text: string;
		readonly startSeconds: number;
		readonly endSeconds: number;
	}>;
}

export interface MockNimiStorageBackend {
	readonly jsonFiles: Map<string, string>;
	readonly assetFiles: Map<
		string,
		{ bytes: Uint8Array; mediaType?: string; createdAt: string; updatedAt: string }
	>;
	readonly uploadedAiArtifacts: Array<{ mimeType: string; bytes: Uint8Array }>;
	readonly scope: NimiAppScope;
	readonly controller: AbortController;
	writeJsonHook?: (relativePath: string) => Promise<void>;
	writeAssetHook?: (relativePath: string) => Promise<void>;
	transcribeHook?: (signal?: AbortSignal) => Promise<void>;
	transcriptionResult?: MockTranscriptionPayload;
}

function makeNotFoundError(message: string): Error & { reasonCode: string } {
	const error = new Error(message) as Error & { reasonCode: string };
	error.reasonCode = "APP_STORAGE_ENTRY_NOT_FOUND";
	return error;
}

async function bodyToBytes(
	body: Uint8Array | Blob | AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
	if (body instanceof Uint8Array) {
		return new Uint8Array(body);
	}
	if (typeof Blob !== "undefined" && body instanceof Blob) {
		return new Uint8Array(await body.arrayBuffer());
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of body) {
		const copy = new Uint8Array(chunk);
		chunks.push(copy);
		total += copy.byteLength;
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

export function createMockNimiScope(
	viewKey: string,
): MockNimiStorageBackend {
	const jsonFiles = new Map<string, string>();
	const assetFiles = new Map<
		string,
		{ bytes: Uint8Array; mediaType?: string; createdAt: string; updatedAt: string }
	>();
	const uploadedAiArtifacts: Array<{ mimeType: string; bytes: Uint8Array }> = [];
	const controller = new AbortController();

	const backend: MockNimiStorageBackend = {
		jsonFiles,
		assetFiles,
		uploadedAiArtifacts,
		controller,
		scope: null as unknown as NimiAppScope,
		transcriptionResult: {
			text: "Hello Nimi captions.",
			language: "en",
			words: [
				{ text: "Hello", startSeconds: 0.1, endSeconds: 0.45 },
				{ text: "Nimi", startSeconds: 0.5, endSeconds: 0.85 },
				{ text: "captions", startSeconds: 0.9, endSeconds: 1.4 },
			],
		},
	};

	const assertNotAborted = () => {
		if (controller.signal.aborted) {
			const error = new Error("session revoked") as Error & {
				reasonCode: string;
			};
			error.reasonCode = "LOCAL_APP_SESSION_REVOKED";
			throw error;
		}
	};

	const jsonClient = createNimiAppRuntimeStorageClient({
		readJson: async (relativePath) => {
			assertNotAborted();
			const raw = jsonFiles.get(relativePath);
			if (raw === undefined) {
				throw makeNotFoundError(`Missing JSON: ${relativePath}`);
			}
			return {
				value: JSON.parse(raw),
				sizeBytes: Buffer.byteLength(raw, "utf8"),
			};
		},
		writeJson: async (relativePath, value) => {
			assertNotAborted();
			if (backend.writeJsonHook) {
				await backend.writeJsonHook(relativePath);
			}
			assertNotAborted();
			const raw = JSON.stringify(value);
			const sizeBytes = Buffer.byteLength(raw, "utf8");
			if (sizeBytes > 256 * 1024) {
				const error = new Error("json document exceeds 256 KiB") as Error & {
					reasonCode: string;
				};
				error.reasonCode = "APP_STORAGE_QUOTA_EXCEEDED";
				throw error;
			}
			jsonFiles.set(relativePath, raw);
			return { value: JSON.parse(raw), sizeBytes };
		},
		removeJson: async (relativePath) => {
			assertNotAborted();
			const removed = jsonFiles.delete(relativePath);
			return { removed };
		},
	});

	const makeAssetRecord = (
		relativePath: string,
		entry: {
			bytes: Uint8Array;
			mediaType?: string;
			createdAt: string;
			updatedAt: string;
		},
	) => ({
		relativePath,
		...(entry.mediaType !== undefined ? { mediaType: entry.mediaType } : {}),
		sizeBytes: entry.bytes.byteLength,
		sha256: `sha256:${createHash("sha256").update(entry.bytes).digest("hex")}`,
		createdAt: entry.createdAt,
		updatedAt: entry.updatedAt,
	});

	const assetsClient = createNimiLocalAppAssetsClient({
		stat: async (relativePath) => {
			assertNotAborted();
			const entry = assetFiles.get(relativePath);
			if (!entry) throw makeNotFoundError(`Missing asset: ${relativePath}`);
			return makeAssetRecord(relativePath, entry);
		},
		list: async ({ prefix, cursor, pageSize }) => {
			assertNotAborted();
			const matching = [...assetFiles.entries()]
				.filter(([path]) => path.startsWith(prefix))
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			const start = cursor ? Number.parseInt(cursor, 10) : 0;
			const limit = pageSize ?? 100;
			const slice = matching.slice(start, start + limit);
			const nextCursor =
				start + slice.length < matching.length
					? String(start + slice.length)
					: "";
			return {
				assets: slice.map(([path, entry]) => makeAssetRecord(path, entry)),
				nextCursor,
			};
		},
		write: async ({ relativePath, body, mediaType, overwrite }) => {
			assertNotAborted();
			if (backend.writeAssetHook) {
				await backend.writeAssetHook(relativePath);
			}
			assertNotAborted();
			const existing = assetFiles.get(relativePath);
			if (existing && !overwrite) {
				const error = new Error("asset exists") as Error & {
					reasonCode: string;
				};
				error.reasonCode = "APP_STORAGE_ENTRY_ALREADY_EXISTS";
				throw error;
			}
			const bytes = await bodyToBytes(body);
			const now = new Date().toISOString();
			const record = {
				bytes,
				mediaType,
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
			};
			assetFiles.set(relativePath, record);
			return makeAssetRecord(relativePath, record);
		},
		read: async ({ relativePath, offset = 0, length }) => {
			assertNotAborted();
			const entry = assetFiles.get(relativePath);
			if (!entry) throw makeNotFoundError(`Missing asset: ${relativePath}`);
			const sliceLength =
				length === undefined
					? entry.bytes.byteLength - offset
					: Math.min(length, entry.bytes.byteLength - offset);
			const slice = entry.bytes.subarray(offset, offset + sliceLength);
			return {
				asset: makeAssetRecord(relativePath, entry),
				range: {
					offset,
					length: slice.byteLength,
					totalSize: entry.bytes.byteLength,
				},
				body: {
					async *[Symbol.asyncIterator]() {
						if (slice.byteLength > 0) {
							yield new Uint8Array(slice);
						}
					},
				},
			};
		},
		remove: async (relativePath) => {
			assertNotAborted();
			return { removed: assetFiles.delete(relativePath) };
		},
		move: async () => {
			throw new Error("not used");
		},
		reveal: async () => ({ revealed: true }),
		adoptArtifact: async () => {
			throw new Error("not used");
		},
	});

	const makeCompletedJob = (jobId: string) => {
		const now = new Date().toISOString();
		const transcript = backend.transcriptionResult ?? {
			text: "Hello Nimi captions.",
			language: "en",
			words: [
				{ text: "Hello", startSeconds: 0.1, endSeconds: 0.45 },
				{ text: "Nimi", startSeconds: 0.5, endSeconds: 0.85 },
				{ text: "captions", startSeconds: 0.9, endSeconds: 1.4 },
			],
		};
		return {
			jobId,
			scenarioType: "speech-transcribe",
			status: "completed",
			submissionOutcome: "accepted",
			stopOutcome: "completed",
			reasonCode: "ACTION_EXECUTED",
			reasonDetail: "",
			createdAt: now,
			updatedAt: now,
			recoveryExpiresAt: null,
			artifacts: [],
			traceId: `trace-${jobId}`,
			progressPercent: 100,
			progressCurrentStep: 1,
			progressTotalSteps: 1,
			transcription: {
				status: "transcribed",
				text: transcript.text,
				language: transcript.language,
				words: transcript.words.map((word) => ({ ...word })),
			},
		};
	};

	const jobs = new Map<string, ReturnType<typeof makeCompletedJob>>();

	const aiClient = {
		artifacts: {
			uploadStream: async ({
				mimeType,
				body,
				signal,
			}: {
				mimeType: string;
				body: Uint8Array;
				signal?: AbortSignal;
			}) => {
				assertNotAborted();
				signal?.throwIfAborted();
				if (backend.transcribeHook) {
					await backend.transcribeHook(signal);
				}
				assertNotAborted();
				signal?.throwIfAborted();
				uploadedAiArtifacts.push({ mimeType, bytes: new Uint8Array(body) });
				return {
					artifactId: `artifact-${uploadedAiArtifacts.length}`,
				};
			},
		},
		scenarioJobs: {
			submit: async () => {
				assertNotAborted();
				const jobId = `job-${jobs.size + 1}`;
				const job = makeCompletedJob(jobId);
				jobs.set(jobId, job);
				return { job };
			},
			get: async (jobId: string) => {
				assertNotAborted();
				const job = jobs.get(jobId) ?? makeCompletedJob(jobId);
				return { job };
			},
			cancel: async (jobId: string) => {
				const job = jobs.get(jobId) ?? makeCompletedJob(jobId);
				return { job: { ...job, status: "canceled" } };
			},
			subscribe: async (jobId: string) => {
				const job = jobs.get(jobId) ?? makeCompletedJob(jobId);
				return {
					async cancel() {},
					async *[Symbol.asyncIterator]() {
						yield {
							type: "completed",
							sequence: "1",
							timestamp: new Date().toISOString(),
							job,
						};
					},
				};
			},
		},
	};

	const { reveal: _omitReveal, ...portableAssets } = assetsClient;
	const scope = {
		viewKey,
		signal: controller.signal,
		client: {
			ai: aiClient,
			storage: {
				...jsonClient,
				assets: portableAssets,
			},
		},
	} as unknown as NimiAppScope;

	(backend as { scope: NimiAppScope }).scope = scope;
	return backend;
}

export function makeSampleProject(
	id: string,
	name: string,
	overrides: Partial<TProject> = {},
): TProject {
	const now = new Date("2026-06-01T12:00:00.000Z");
	const defaultScene = buildDefaultScene({ name: "Main scene", isMain: true });
	const mainScene = {
		...defaultScene,
		id: `scene-${id}`,
		bookmarks: [{ time: 100, note: "Intro" }],
		createdAt: now,
		updatedAt: now,
	};
	return {
		metadata: {
			id,
			name,
			duration: 1200,
			createdAt: now,
			updatedAt: now,
		},
		scenes: [mainScene],
		currentSceneId: mainScene.id,
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			canvasSizeMode: "preset",
			lastCustomCanvasSize: null,
			originalCanvasSize: null,
			background: { type: "color", color: "#000000" },
		},
		version: CURRENT_PROJECT_VERSION,
		...overrides,
	};
}
