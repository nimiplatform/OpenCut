import type { EditorCore } from "@/core";

type SaveManagerOptions = {
	debounceMs?: number;
};

export class SaveManager {
	private debounceMs: number;
	private isPaused = false;
	private storageAvailable = true;
	private isSaving = false;
	private hasPendingSave = false;
	private dirtyRevision = 0;
	private activeSavePromise: Promise<void> | null = null;
	private saveTimer: ReturnType<typeof setTimeout> | null = null;
	private unsubscribeHandlers: Array<() => void> = [];

	constructor({
		editor,
		debounceMs = 800,
	}: {
		editor: EditorCore;
	} & SaveManagerOptions) {
		this.editor = editor;
		this.debounceMs = debounceMs;
	}

	private editor: EditorCore;

	start(): void {
		if (this.unsubscribeHandlers.length > 0) return;

		this.unsubscribeHandlers = [
			this.editor.scenes.subscribe(() => {
				this.markDirty();
			}),
			this.editor.timeline.subscribe(() => {
				this.markDirty();
			}),
		];
	}

	stop(): void {
		for (const unsubscribe of this.unsubscribeHandlers) {
			unsubscribe();
		}
		this.unsubscribeHandlers = [];
		this.clearTimer();
	}

	setStorageAvailable(available: boolean): void {
		this.storageAvailable = available;
		// A write bound to the previous connection cannot confirm the current draft.
		if (this.isSaving) this.hasPendingSave = true;
		if (!available) this.clearTimer();
		else if (this.hasPendingSave) this.queueSave();
	}

	pause(): void {
		this.isPaused = true;
	}

	resume(): void {
		this.isPaused = false;
		if (this.hasPendingSave) {
			this.queueSave();
		}
	}

	markDirty({ force = false }: { force?: boolean } = {}): void {
		if (this.isPaused && !force) return;
		this.dirtyRevision += 1;
		this.hasPendingSave = true;
		this.queueSave();
	}

	async flush(): Promise<void> {
		if (!this.activeSavePromise) {
			this.hasPendingSave = true;
			await this.saveNow();
		} else {
			await this.activeSavePromise;
			if (this.hasPendingSave && !this.activeSavePromise) {
				await this.saveNow();
			}
		}

		while (this.activeSavePromise) {
			await this.activeSavePromise;
		}
	}

	getDirtyRevision(): number {
		return this.dirtyRevision;
	}

	getIsDirty(): boolean {
		return this.hasPendingSave || this.isSaving;
	}

	private queueSave(): void {
		if (!this.storageAvailable || this.isSaving) return;
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
		}
		this.saveTimer = setTimeout(() => {
			void this.saveNow().catch(() => {});
		}, this.debounceMs);
	}

	private async saveNow(): Promise<void> {
		if (!this.storageAvailable || this.isSaving) return;
		if (!this.hasPendingSave) return;

		const activeProject = this.editor.project.getActiveOrNull();
		if (!activeProject) return;
		if (this.editor.project.getIsLoading()) return;
		if (this.editor.project.getMigrationState().isMigrating) return;

		this.isSaving = true;
		this.hasPendingSave = false;
		this.clearTimer();

		let run: Promise<void> | null = null;
		let finished = false;
		run = (async () => {
			let saved = false;
			try {
				saved = await this.editor.project.saveCurrentProject();
			} finally {
				const editedDuringSave = this.hasPendingSave;
				if (!saved) {
					this.hasPendingSave = true;
				}
				this.isSaving = false;
				finished = true;
				if (run !== null && this.activeSavePromise === run) {
					this.activeSavePromise = null;
				}
				if (editedDuringSave) {
					this.queueSave();
				}
			}
		})();

		if (!finished) {
			this.activeSavePromise = run;
		}
		await run;
	}

	private clearTimer(): void {
		if (!this.saveTimer) return;
		clearTimeout(this.saveTimer);
		this.saveTimer = null;
	}
}
