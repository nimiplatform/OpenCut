import { IndexedDBAdapter } from "./indexeddb-adapter";
import { encodeNimiStorageSegment } from "./nimi-adapter";
import { OPFSAdapter } from "./opfs-adapter";
import type { StorageAdapter } from "./types";

export interface JsonStorageAdapter<T> extends StorageAdapter<T> {
	getAll(): Promise<T[]>;
}

const GUEST_PROJECTS_DB = "opencut-guest-projects";
const GUEST_SAVED_SOUNDS_DB = "opencut-guest-saved-sounds";

function supportsIndexedDB(): boolean {
	return (
		typeof indexedDB !== "undefined" &&
		typeof indexedDB.open === "function"
	);
}

function supportsWritableOPFS(): boolean {
	return (
		typeof navigator !== "undefined" &&
		OPFSAdapter.isSupported() &&
		typeof FileSystemFileHandle !== "undefined" &&
		typeof FileSystemFileHandle.prototype.createWritable === "function"
	);
}

export class MemoryJsonAdapter<T> implements JsonStorageAdapter<T> {
	private readonly store: Map<string, string>;

	constructor(store: Map<string, string> = new Map()) {
		this.store = store;
	}

	async get(key: string): Promise<T | null> {
		const raw = this.store.get(key);
		return raw === undefined ? null : (JSON.parse(raw) as T);
	}

	async set({ key, value }: { key: string; value: T }): Promise<void> {
		this.store.set(key, JSON.stringify(value));
	}

	async remove(key: string): Promise<void> {
		this.store.delete(key);
	}

	async list(): Promise<string[]> {
		return [...this.store.keys()];
	}

	async getAll(): Promise<T[]> {
		const items: T[] = [];
		for (const raw of this.store.values()) {
			items.push(JSON.parse(raw) as T);
		}
		return items;
	}

	async clear(): Promise<void> {
		this.store.clear();
	}
}

export class MemoryFileAdapter implements StorageAdapter<File> {
	private readonly store: Map<string, File>;

	constructor(store: Map<string, File> = new Map()) {
		this.store = store;
	}

	async get(key: string): Promise<File | null> {
		return this.store.get(key) ?? null;
	}

	async set({ key, value }: { key: string; value: File }): Promise<void> {
		this.store.set(key, value);
	}

	async remove(key: string): Promise<void> {
		this.store.delete(key);
	}

	async list(): Promise<string[]> {
		return [...this.store.keys()];
	}

	async clear(): Promise<void> {
		this.store.clear();
	}
}

interface StoredFileRecord {
	readonly id: string;
	readonly file: File;
}

class IndexedDBFileAdapter implements StorageAdapter<File> {
	private readonly dbName: string;
	private readonly storeName: string;
	private readonly version: number;

	constructor({
		dbName,
		storeName = "files",
		version = 1,
	}: {
		dbName: string;
		storeName?: string;
		version?: number;
	}) {
		this.dbName = dbName;
		this.storeName = storeName;
		this.version = version;
	}

	private async getDB(): Promise<IDBDatabase> {
		return new Promise((resolve, reject) => {
			const request = indexedDB.open(this.dbName, this.version);
			request.onerror = () => reject(request.error);
			request.onsuccess = () => resolve(request.result);
			request.onupgradeneeded = (event) => {
				const db = (event.target as IDBOpenDBRequest).result;
				if (!db.objectStoreNames.contains(this.storeName)) {
					db.createObjectStore(this.storeName, { keyPath: "id" });
				}
			};
		});
	}

	async get(key: string): Promise<File | null> {
		const db = await this.getDB();
		const tx = db.transaction([this.storeName], "readonly");
		const store = tx.objectStore(this.storeName);
		return new Promise((resolve, reject) => {
			const request = store.get(key);
			request.onerror = () => reject(request.error);
			request.onsuccess = () => {
				const record = request.result as StoredFileRecord | undefined;
				resolve(record?.file ?? null);
			};
		});
	}

	async set({ key, value }: { key: string; value: File }): Promise<void> {
		const db = await this.getDB();
		const tx = db.transaction([this.storeName], "readwrite");
		const store = tx.objectStore(this.storeName);
		return new Promise((resolve, reject) => {
			const request = store.put({ id: key, file: value } satisfies StoredFileRecord);
			request.onerror = () => reject(request.error);
			request.onsuccess = () => resolve();
		});
	}

	async remove(key: string): Promise<void> {
		const db = await this.getDB();
		const tx = db.transaction([this.storeName], "readwrite");
		const store = tx.objectStore(this.storeName);
		return new Promise((resolve, reject) => {
			const request = store.delete(key);
			request.onerror = () => reject(request.error);
			request.onsuccess = () => resolve();
		});
	}

	async list(): Promise<string[]> {
		const db = await this.getDB();
		const tx = db.transaction([this.storeName], "readonly");
		const store = tx.objectStore(this.storeName);
		return new Promise((resolve, reject) => {
			const request = store.getAllKeys();
			request.onerror = () => reject(request.error);
			request.onsuccess = () => resolve(request.result as string[]);
		});
	}

	async clear(): Promise<void> {
		const db = await this.getDB();
		const tx = db.transaction([this.storeName], "readwrite");
		const store = tx.objectStore(this.storeName);
		return new Promise((resolve, reject) => {
			const request = store.clear();
			request.onerror = () => reject(request.error);
			request.onsuccess = () => resolve();
		});
	}
}

class EncodedKeyFileAdapter implements StorageAdapter<File> {
	constructor(private readonly inner: StorageAdapter<File>) {}

	async get(key: string): Promise<File | null> {
		return this.inner.get(encodeNimiStorageSegment(key));
	}

	async set({ key, value }: { key: string; value: File }): Promise<void> {
		return this.inner.set({ key: encodeNimiStorageSegment(key), value });
	}

	async remove(key: string): Promise<void> {
		return this.inner.remove(encodeNimiStorageSegment(key));
	}

	async list(): Promise<string[]> {
		return this.inner.list();
	}

	async clear(): Promise<void> {
		return this.inner.clear();
	}
}

export interface GuestMemoryFallbackState {
	readonly projects: Map<string, string>;
	readonly savedSounds: Map<string, string>;
	readonly mediaMeta: Map<string, Map<string, string>>;
	readonly mediaFiles: Map<string, Map<string, File>>;
}

export function createGuestMemoryFallbackState(): GuestMemoryFallbackState {
	return {
		projects: new Map(),
		savedSounds: new Map(),
		mediaMeta: new Map(),
		mediaFiles: new Map(),
	};
}

export function createGuestProjectsAdapter<T>(
	fallback: GuestMemoryFallbackState,
): JsonStorageAdapter<T> {
	if (supportsIndexedDB()) {
		return new IndexedDBAdapter<T>({
			dbName: GUEST_PROJECTS_DB,
			storeName: "projects",
			version: 1,
		});
	}
	return new MemoryJsonAdapter<T>(fallback.projects);
}

export function createGuestSavedSoundsAdapter<T>(
	fallback: GuestMemoryFallbackState,
): JsonStorageAdapter<T> {
	if (supportsIndexedDB()) {
		return new IndexedDBAdapter<T>({
			dbName: GUEST_SAVED_SOUNDS_DB,
			storeName: "saved-sounds",
			version: 1,
		});
	}
	return new MemoryJsonAdapter<T>(fallback.savedSounds);
}

export function createGuestProjectMediaAdapters<T>(
	projectId: string,
	fallback: GuestMemoryFallbackState,
): {
	mediaMetadataAdapter: JsonStorageAdapter<T>;
	mediaAssetsAdapter: StorageAdapter<File>;
} {
	const encodedProjectId = encodeNimiStorageSegment(projectId);
	let mediaMetadataAdapter: JsonStorageAdapter<T>;
	if (supportsIndexedDB()) {
		mediaMetadataAdapter = new IndexedDBAdapter<T>({
			dbName: `opencut-guest-media-meta-${encodedProjectId}`,
			storeName: "media-metadata",
			version: 1,
		});
	} else {
		let metaMap = fallback.mediaMeta.get(projectId);
		if (!metaMap) {
			metaMap = new Map();
			fallback.mediaMeta.set(projectId, metaMap);
		}
		mediaMetadataAdapter = new MemoryJsonAdapter<T>(metaMap);
	}

	let mediaAssetsAdapter: StorageAdapter<File>;
	if (supportsWritableOPFS()) {
		mediaAssetsAdapter = new EncodedKeyFileAdapter(
			new OPFSAdapter(`opencut-guest-media-${encodedProjectId}`),
		);
	} else if (supportsIndexedDB()) {
		mediaAssetsAdapter = new IndexedDBFileAdapter({
			dbName: `opencut-guest-media-files-${encodedProjectId}`,
			storeName: "files",
			version: 1,
		});
	} else {
		let fileMap = fallback.mediaFiles.get(projectId);
		if (!fileMap) {
			fileMap = new Map();
			fallback.mediaFiles.set(projectId, fileMap);
		}
		mediaAssetsAdapter = new MemoryFileAdapter(fileMap);
	}

	return {
		mediaMetadataAdapter,
		mediaAssetsAdapter,
	};
}
