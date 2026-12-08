import { describe, expect, test } from "bun:test";
import {
	StorageService,
	sanitizeStorageAccountScope,
} from "@/services/storage/service";

describe("StorageService account scoping", () => {
	test("keeps default database and OPFS names when unscoped", () => {
		const service = new StorageService();
		expect(service.getAccountScope()).toBeNull();
		expect(service.getProjectsDbName()).toBe("video-editor-projects");
		expect(
			service.getProjectMediaStorageNames({ projectId: "proj-1" }),
		).toEqual({
			mediaDbName: "video-editor-media-proj-1",
			opfsDirectoryName: "media-files-proj-1",
		});
	});

	test("isolates IndexedDB and OPFS names per Nimi accountId and sanitizes unsafe characters", () => {
		const service = new StorageService();
		const scopeA = service.setAccountScope("acct-alice");
		expect(scopeA).toBe("acct-acct-alice");
		expect(service.getProjectsDbName()).toBe(
			"video-editor-projects-acct-acct-alice",
		);
		expect(
			service.getProjectMediaStorageNames({ projectId: "proj-1" }),
		).toEqual({
			mediaDbName: "video-editor-media-acct-acct-alice-proj-1",
			opfsDirectoryName: "media-files-acct-acct-alice-proj-1",
		});

		const scopeB = service.setAccountScope("user/bob@nimi:42");
		expect(scopeB).toBeTruthy();
		expect(scopeB).not.toContain("/");
		expect(scopeB).not.toContain(":");
		expect(scopeB).not.toBe(scopeA);
		expect(service.getProjectsDbName()).toBe(
			`video-editor-projects-${scopeB}`,
		);
		expect(
			service.getProjectMediaStorageNames({ projectId: "proj-1" }),
		).toEqual({
			mediaDbName: `video-editor-media-${scopeB}-proj-1`,
			opfsDirectoryName: `media-files-${scopeB}-proj-1`,
		});

		service.setAccountScope(null);
		expect(service.getAccountScope()).toBeNull();
		expect(service.getProjectsDbName()).toBe("video-editor-projects");
	});

	test("produces distinct bounded scopes for very long account IDs", () => {
		const longA = `${"a".repeat(120)}-1`;
		const longB = `${"a".repeat(120)}-2`;
		const scopeA = sanitizeStorageAccountScope(longA);
		const scopeB = sanitizeStorageAccountScope(longB);
		expect(scopeA).toBeTruthy();
		expect(scopeB).toBeTruthy();
		expect(scopeA).not.toBe(scopeB);
		expect(scopeA!.length).toBeLessThanOrEqual(85);
		expect(scopeB!.length).toBeLessThanOrEqual(85);
	});
});
