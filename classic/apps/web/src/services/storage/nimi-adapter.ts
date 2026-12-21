import type { NimiAppScope } from "@nimiplatform/app-shell";
import { isNimiStorageNotFoundError as isSdkNimiStorageNotFoundError } from "@nimiplatform/sdk/app";
import type { StorageAdapter } from "./types";

type NimiStorageJsonValue = Parameters<
	NimiAppScope["client"]["storage"]["writeJson"]
>[1];

const MAX_INLINE_JSON_BYTES = 240 * 1024;
const MAX_INLINE_JSON_DEPTH = 28;
const MAX_INLINE_JSON_NODES = 90_000;
const ASSET_LIST_PAGE_SIZE = 500;
const VALID_MEDIA_TYPE_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
const SAFE_DIRECT_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export class NimiStorageUnavailableError extends Error {
	readonly code = "NIMI_STORAGE_UNAVAILABLE";

	constructor(message = "Sign in to Nimi before accessing OpenCut storage.") {
		super(message);
		this.name = "NimiStorageUnavailableError";
	}
}

export class NimiStorageAbortedError extends Error {
	readonly code = "NIMI_STORAGE_ABORTED";

	constructor(message = "OpenCut storage scope is no longer active.") {
		super(message);
		this.name = "NimiStorageAbortedError";
	}
}

function readErrorStrings(error: unknown): string[] {
	const values: string[] = [];
	const visited = new Set<unknown>();
	let current: unknown = error;
	while (current && typeof current === "object" && !visited.has(current)) {
		visited.add(current);
		const record = current as Record<string, unknown>;
		for (const field of ["reasonCode", "code", "name", "message"]) {
			const raw = record[field];
			if (typeof raw === "string") {
				values.push(raw);
			} else if (typeof raw === "number") {
				values.push(String(raw));
			}
		}
		current = record.cause;
	}
	return values;
}

export function isNimiStorageNotFoundError(error: unknown): boolean {
	if (isSdkNimiStorageNotFoundError(error)) {
		return true;
	}
	for (const token of readErrorStrings(error)) {
		if (
			token === "APP_STORAGE_ENTRY_NOT_FOUND" ||
			token === "not-found" ||
			token === "NOT_FOUND" ||
			token === "NotFoundError" ||
			token === "5"
		) {
			return true;
		}
	}
	return false;
}

export function isNimiStorageQuotaError(error: unknown): boolean {
	for (const token of readErrorStrings(error)) {
		if (
			token === "APP_STORAGE_QUOTA_EXCEEDED" ||
			token === "APP_STORAGE_OBJECT_TOO_LARGE" ||
			token === "RESOURCE_EXHAUSTED"
		) {
			return true;
		}
	}
	return false;
}

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
	0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
	0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
	0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
	0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
	0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
	const bytes = textEncoder.encode(input);
	const bitLength = bytes.length * 8;
	const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLength);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
	view.setUint32(paddedLength - 4, bitLength >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Uint32Array(64);
	for (let offset = 0; offset < paddedLength; offset += 64) {
		for (let i = 0; i < 16; i += 1) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i += 1) {
			const s0 =
				((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
				((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
				(w[i - 15] >>> 3);
			const s1 =
				((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
				((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
				(w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i += 1) {
			const S1 =
				((e >>> 6) | (e << 26)) ^
				((e >>> 11) | (e << 21)) ^
				((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 =
				((a >>> 2) | (a << 30)) ^
				((a >>> 13) | (a << 19)) ^
				((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	return [h0, h1, h2, h3, h4, h5, h6, h7]
		.map((word) => word.toString(16).padStart(8, "0"))
		.join("");
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(encoded: string): Uint8Array {
	const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
	const padding = (4 - (padded.length % 4)) % 4;
	const binary = atob(padded + "=".repeat(padding));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

export function encodeNimiStorageSegment(raw: string): string {
	if (SAFE_DIRECT_SEGMENT_RE.test(raw)) {
		return `k_${raw}`;
	}
	const encoded = `x_${bytesToBase64Url(textEncoder.encode(raw))}`;
	if (encoded.length <= 96) {
		return encoded;
	}
	return `h_${sha256Hex(raw)}`;
}

export function decodeNimiStorageSegment(segment: string): string {
	if (segment.startsWith("k_")) {
		return segment.slice(2);
	}
	if (segment.startsWith("x_")) {
		try {
			return textDecoder.decode(base64UrlToBytes(segment.slice(2)));
		} catch {
			return segment;
		}
	}
	return segment;
}

function normalizeMediaType(mediaType: string | undefined): string {
	const base = mediaType?.split(";")[0]?.trim().toLowerCase() ?? "";
	if (base && VALID_MEDIA_TYPE_RE.test(base)) {
		return base;
	}
	return "application/octet-stream";
}

function fitsInlineJsonBounds(
	value: unknown,
	depth = 0,
	state = { nodes: 0 },
): boolean {
	state.nodes += 1;
	if (depth > MAX_INLINE_JSON_DEPTH || state.nodes > MAX_INLINE_JSON_NODES) {
		return false;
	}
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		typeof value === "number"
	) {
		return true;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			if (!fitsInlineJsonBounds(item, depth + 1, state)) return false;
		}
		return true;
	}
	if (typeof value === "object") {
		for (const item of Object.values(value as Record<string, unknown>)) {
			if (!fitsInlineJsonBounds(item, depth + 1, state)) return false;
		}
		return true;
	}
	return false;
}

function sanitizeJsonValue(value: unknown): {
	json: NimiStorageJsonValue;
	serialized: string;
} {
	const serialized = JSON.stringify(value) ?? "null";
	return {
		json: JSON.parse(serialized) as NimiStorageJsonValue,
		serialized,
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readAssetBytes(
	scope: NimiAppScope,
	relativePath: string,
	assertActive: () => void,
): Promise<{ bytes: Uint8Array; mediaType?: string } | null> {
	assertActive();
	let readResult: Awaited<
		ReturnType<NimiAppScope["client"]["storage"]["assets"]["read"]>
	>;
	try {
		readResult = await scope.client.storage.assets.read({ relativePath });
	} catch (error) {
		if (isNimiStorageNotFoundError(error)) {
			return null;
		}
		throw error;
	}
	assertActive();
	const chunks: Uint8Array[] = [];
	let totalLength = 0;
	for await (const chunk of readResult.body) {
		assertActive();
		const copy = new Uint8Array(chunk.byteLength);
		copy.set(chunk);
		chunks.push(copy);
		totalLength += copy.byteLength;
	}
	assertActive();
	const merged = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes: merged, mediaType: readResult.asset.mediaType };
}

async function removeAssetQuietly(
	scope: NimiAppScope,
	relativePath: string,
): Promise<void> {
	try {
		await scope.client.storage.assets.remove(relativePath);
	} catch (error) {
		if (!isNimiStorageNotFoundError(error)) {
			throw error;
		}
	}
}

interface StoredJsonEnvelope {
	readonly __nimiV: 1;
	readonly value?: NimiStorageJsonValue;
	readonly assetRef?: string;
}

interface StoredIndexDocument {
	readonly version: 1;
	readonly keys: readonly string[];
}

export class NimiStorageJsonAdapter<T> implements StorageAdapter<T> {
	private readonly scope: NimiAppScope;
	private readonly namespace: string;
	private readonly isCurrent: () => boolean;
	private readonly spilledKeys = new Set<string>();
	private mutationQueue: Promise<void> = Promise.resolve();

	constructor({
		scope,
		namespace,
		isCurrent = () => true,
	}: {
		scope: NimiAppScope;
		namespace: string;
		isCurrent?: () => boolean;
	}) {
		this.scope = scope;
		this.namespace = namespace.replace(/^\/+|\/+$/g, "");
		this.isCurrent = isCurrent;
	}

	private assertActive(): void {
		if (this.scope.signal.aborted || !this.isCurrent()) {
			throw new NimiStorageAbortedError();
		}
	}

	private get indexPath(): string {
		return `${this.namespace}/index.json`;
	}

	private entryPath(key: string): string {
		return `${this.namespace}/entries/${encodeNimiStorageSegment(key)}.json`;
	}

	private largeAssetPath(key: string): string {
		return `${this.namespace}/large/${encodeNimiStorageSegment(key)}.json`;
	}

	private enqueue<R>(operation: () => Promise<R>): Promise<R> {
		const next = this.mutationQueue.catch(() => undefined).then(() => {
			this.assertActive();
			return operation();
		});
		this.mutationQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private async readIndexKeys(): Promise<string[]> {
		this.assertActive();
		try {
			const doc = await this.scope.client.storage.readJson(this.indexPath);
			this.assertActive();
			if (isPlainRecord(doc.value)) {
				if (typeof doc.value.assetRef === "string") {
					const asset = await readAssetBytes(
						this.scope,
						doc.value.assetRef,
						() => this.assertActive(),
					);
					if (!asset) return [];
					const parsed = JSON.parse(textDecoder.decode(asset.bytes)) as unknown;
					if (isPlainRecord(parsed) && Array.isArray(parsed.keys)) {
						return parsed.keys.filter(
							(item): item is string => typeof item === "string",
						);
					}
					return [];
				}
				if (Array.isArray(doc.value.keys)) {
					return doc.value.keys.filter(
						(item): item is string => typeof item === "string",
					);
				}
			}
			return [];
		} catch (error) {
			if (isNimiStorageNotFoundError(error)) {
				return [];
			}
			throw error;
		}
	}

	private async writeIndexKeys(keys: readonly string[]): Promise<void> {
		this.assertActive();
		const payload: StoredIndexDocument = { version: 1, keys: [...keys] };
		const serialized = JSON.stringify(payload);
		const byteLength = textEncoder.encode(serialized).byteLength;
		const indexAssetPath = `${this.namespace}/large/index.json`;
		if (byteLength <= MAX_INLINE_JSON_BYTES) {
			await this.scope.client.storage.writeJson(
				this.indexPath,
				payload as unknown as NimiStorageJsonValue,
			);
		} else {
			await this.scope.client.storage.assets.write({
				relativePath: indexAssetPath,
				body: textEncoder.encode(serialized),
				mediaType: "application/json",
				overwrite: true,
			});
			this.assertActive();
			await this.scope.client.storage.writeJson(this.indexPath, {
				__nimiV: 1,
				assetRef: indexAssetPath,
			});
		}
		this.assertActive();
	}

	async get(key: string): Promise<T | null> {
		this.assertActive();
		let doc: Awaited<
			ReturnType<NimiAppScope["client"]["storage"]["readJson"]>
		>;
		try {
			doc = await this.scope.client.storage.readJson(this.entryPath(key));
		} catch (error) {
			if (isNimiStorageNotFoundError(error)) {
				return null;
			}
			throw error;
		}
		this.assertActive();
		if (isPlainRecord(doc.value) && doc.value.__nimiV === 1) {
			if (typeof doc.value.assetRef === "string") {
				const asset = await readAssetBytes(
					this.scope,
					doc.value.assetRef,
					() => this.assertActive(),
				);
				if (!asset) return null;
				return JSON.parse(textDecoder.decode(asset.bytes)) as T;
			}
			return (doc.value.value ?? null) as T | null;
		}
		return (doc.value ?? null) as T | null;
	}

	async set({ key, value }: { key: string; value: T }): Promise<void> {
		return this.enqueue(async () => {
			this.assertActive();
			const { json, serialized } = sanitizeJsonValue(value);
			const envelope: StoredJsonEnvelope = { __nimiV: 1, value: json };
			const envelopeBytes = textEncoder.encode(
				JSON.stringify(envelope),
			).byteLength;
			const entryPath = this.entryPath(key);
			const largePath = this.largeAssetPath(key);

			if (
				envelopeBytes <= MAX_INLINE_JSON_BYTES &&
				fitsInlineJsonBounds(envelope)
			) {
				await this.scope.client.storage.writeJson(
					entryPath,
					envelope as unknown as NimiStorageJsonValue,
				);
				this.assertActive();
				if (this.spilledKeys.delete(key)) {
					await removeAssetQuietly(this.scope, largePath).catch(
						() => undefined,
					);
				}
			} else {
				await this.scope.client.storage.assets.write({
					relativePath: largePath,
					body: textEncoder.encode(serialized),
					mediaType: "application/json",
					overwrite: true,
				});
				this.assertActive();
				const pointer: StoredJsonEnvelope = {
					__nimiV: 1,
					assetRef: largePath,
				};
				await this.scope.client.storage.writeJson(
					entryPath,
					pointer as unknown as NimiStorageJsonValue,
				);
				this.spilledKeys.add(key);
				this.assertActive();
			}

			const keys = await this.readIndexKeys();
			if (!keys.includes(key)) {
				keys.push(key);
				await this.writeIndexKeys(keys);
			}
		});
	}

	async remove(key: string): Promise<void> {
		return this.enqueue(async () => {
			this.assertActive();
			const entryPath = this.entryPath(key);
			const largePath = this.largeAssetPath(key);
			try {
				await this.scope.client.storage.removeJson(entryPath);
			} catch (error) {
				if (!isNimiStorageNotFoundError(error)) {
					throw error;
				}
			}
			await removeAssetQuietly(this.scope, largePath).catch(() => undefined);
			this.assertActive();

			const keys = await this.readIndexKeys();
			const nextKeys = keys.filter((existing) => existing !== key);
			if (nextKeys.length !== keys.length) {
				await this.writeIndexKeys(nextKeys);
			}
		});
	}

	async list(): Promise<string[]> {
		return this.readIndexKeys();
	}

	async getAll(): Promise<T[]> {
		const keys = await this.readIndexKeys();
		const items: T[] = [];
		for (const key of keys) {
			this.assertActive();
			const value = await this.get(key);
			if (value !== null) {
				items.push(value);
			}
		}
		this.assertActive();
		return items;
	}

	async clear(): Promise<void> {
		return this.enqueue(async () => {
			const keys = await this.readIndexKeys();
			for (const key of keys) {
				this.assertActive();
				try {
					await this.scope.client.storage.removeJson(this.entryPath(key));
				} catch (error) {
					if (!isNimiStorageNotFoundError(error)) {
						throw error;
					}
				}
				await removeAssetQuietly(
					this.scope,
					this.largeAssetPath(key),
				).catch(() => undefined);
			}
			this.assertActive();
			try {
				await this.scope.client.storage.removeJson(this.indexPath);
			} catch (error) {
				if (!isNimiStorageNotFoundError(error)) {
					throw error;
				}
			}
			await removeAssetQuietly(
				this.scope,
				`${this.namespace}/large/index.json`,
			).catch(() => undefined);
		});
	}
}

export class NimiStorageMediaAdapter implements StorageAdapter<File> {
	private readonly scope: NimiAppScope;
	private readonly prefix: string;
	private readonly isCurrent: () => boolean;

	constructor({
		scope,
		projectId,
		isCurrent = () => true,
	}: {
		scope: NimiAppScope;
		projectId: string;
		isCurrent?: () => boolean;
	}) {
		this.scope = scope;
		this.prefix = `opencut/media/${encodeNimiStorageSegment(projectId)}/`;
		this.isCurrent = isCurrent;
	}

	private assertActive(): void {
		if (this.scope.signal.aborted || !this.isCurrent()) {
			throw new NimiStorageAbortedError();
		}
	}

	private assetPath(key: string): string {
		return `${this.prefix}${encodeNimiStorageSegment(key)}`;
	}

	async get(key: string): Promise<File | null> {
		const loaded = await readAssetBytes(
			this.scope,
			this.assetPath(key),
			() => this.assertActive(),
		);
		if (!loaded) return null;
		const copy = new Uint8Array(loaded.bytes.byteLength);
		copy.set(loaded.bytes);
		return new File([copy], key, {
			type: loaded.mediaType ?? "application/octet-stream",
		});
	}

	async set({ key, value: file }: { key: string; value: File }): Promise<void> {
		this.assertActive();
		const body =
			typeof Blob !== "undefined" && file instanceof Blob
				? file
				: new Uint8Array(await file.arrayBuffer());
		this.assertActive();
		await this.scope.client.storage.assets.write({
			relativePath: this.assetPath(key),
			body,
			mediaType: normalizeMediaType(file.type),
			overwrite: true,
		});
		this.assertActive();
	}

	async remove(key: string): Promise<void> {
		this.assertActive();
		await removeAssetQuietly(this.scope, this.assetPath(key));
		this.assertActive();
	}

	async list(): Promise<string[]> {
		const keys: string[] = [];
		let cursor: string | undefined;
		do {
			this.assertActive();
			const page = await this.scope.client.storage.assets.list({
				prefix: this.prefix,
				cursor,
				pageSize: ASSET_LIST_PAGE_SIZE,
			});
			this.assertActive();
			for (const asset of page.assets) {
				if (asset.relativePath.startsWith(this.prefix)) {
					keys.push(
						decodeNimiStorageSegment(
							asset.relativePath.slice(this.prefix.length),
						),
					);
				}
			}
			cursor = page.nextCursor || undefined;
		} while (cursor);
		return keys;
	}

	async clear(): Promise<void> {
		const relativePaths: string[] = [];
		let cursor: string | undefined;
		do {
			this.assertActive();
			const page = await this.scope.client.storage.assets.list({
				prefix: this.prefix,
				cursor,
				pageSize: ASSET_LIST_PAGE_SIZE,
			});
			this.assertActive();
			for (const asset of page.assets) {
				relativePaths.push(asset.relativePath);
			}
			cursor = page.nextCursor || undefined;
		} while (cursor);

		for (const relativePath of relativePaths) {
			this.assertActive();
			await removeAssetQuietly(this.scope, relativePath);
		}
		this.assertActive();
	}
}
