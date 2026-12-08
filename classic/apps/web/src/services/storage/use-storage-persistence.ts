"use client";

export function useStoragePersistence() {
	// Canonical OpenCut projects and media live in Nimi Runtime-mediated storage
	// (`scope.client.storage`), not browser IndexedDB/OPFS, so the browser
	// storage persistence dialog is not applicable.
	return {
		showDialog: false,
		onConfirm: async () => {},
		onDismiss: () => {},
	};
}
