import { expect, mock, test } from "bun:test";
import { createTimelineAudioBuffer, decodeAudioToFloat32 } from "@/media/audio";
import type { SceneTracks } from "@/timeline";

test("releases owned audio contexts on silence and decode errors, and keeps a caller's context open", async () => {
	const close = mock(async () => {});
	class TestContext {
		close = close;
		async decodeAudioData() { throw new Error("invalid audio"); }
	}
	const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", { configurable: true, value: { AudioContext: TestContext } });
	try {
		const tracks: SceneTracks = {
			main: { type: "video", name: "Main", id: "main", elements: [], muted: false, hidden: false },
			audio: [], overlay: [],
		};
		const timeline = { tracks, duration: 1, mediaAssets: [] };
		expect(await createTimelineAudioBuffer(timeline)).toBeNull();
		expect(close).toHaveBeenCalledTimes(1);
		const caller = new TestContext() as unknown as AudioContext;
		expect(await createTimelineAudioBuffer({ ...timeline, audioContext: caller })).toBeNull();
		expect(close).toHaveBeenCalledTimes(1);
		await expect(decodeAudioToFloat32({ audioBlob: new Blob() })).rejects.toThrow("invalid audio");
		expect(close).toHaveBeenCalledTimes(2);
	} finally {
		if (previous) Object.defineProperty(globalThis, "window", previous);
		else Reflect.deleteProperty(globalThis, "window");
	}
});
