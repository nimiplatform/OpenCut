import { DEFAULT_FPS } from "@/fps/defaults";
import { createWavBlob } from "@/media/mediabunny";
import type { MediaAsset } from "@/media/types";
import type { TProject } from "@/project/types";
import { CURRENT_PROJECT_VERSION } from "@/services/storage/migrations";
import { storageService } from "@/services/storage/service";
import type {
	AudioTrack,
	ImageElement,
	TextElement,
	TextTrack,
	UploadAudioElement,
} from "@/timeline";
import {
	buildElementFromMedia,
	buildTextElement,
} from "@/timeline/element-utils";
import {
	buildDefaultScene,
	getProjectDurationFromScenes,
} from "@/timeline/scenes";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@/wasm";
import { GUEST_SAMPLE_PROJECT_ID } from "./workspace-scope";

const SAMPLE_WIDTH = 1280;
const SAMPLE_HEIGHT = 720;
const CLIP_DURATION_SECONDS = 2.5;
const TOTAL_DURATION_SECONDS = CLIP_DURATION_SECONDS * 2;
const AUDIO_SAMPLE_RATE = 22050;

interface SampleVisualSpec {
	readonly id: string;
	readonly fileStem: string;
	readonly badge: string;
	readonly heading: string;
	readonly subheading: string;
	readonly timecode: string;
	readonly bgStart: string;
	readonly bgEnd: string;
	readonly accent: string;
	readonly accentSecondary: string;
}

const SAMPLE_VISUALS: readonly SampleVisualSpec[] = [
	{
		id: "guest-sample-clip-1",
		fileStem: "scene-01-opening",
		badge: "SCENE 01",
		heading: "OPENING CUT",
		subheading: "OpenCut Sample Timeline",
		timecode: "00:00:00",
		bgStart: "#0B1620",
		bgEnd: "#133548",
		accent: "#6BB9CF",
		accentSecondary: "#38BDF8",
	},
	{
		id: "guest-sample-clip-2",
		fileStem: "scene-02-highlight",
		badge: "SCENE 02",
		heading: "TIMELINE EDIT",
		subheading: "Trim, Reorder, Caption & Export",
		timecode: "00:02:15",
		bgStart: "#181529",
		bgEnd: "#38254A",
		accent: "#F59E0B",
		accentSecondary: "#6BB9CF",
	},
];

let pendingSeedPromise: Promise<string | null> | null = null;

function buildSampleSvg(spec: SampleVisualSpec): string {
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${SAMPLE_WIDTH}" height="${SAMPLE_HEIGHT}" viewBox="0 0 ${SAMPLE_WIDTH} ${SAMPLE_HEIGHT}">`,
		"<defs>",
		`<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">`,
		`<stop offset="0%" stop-color="${spec.bgStart}"/>`,
		`<stop offset="100%" stop-color="${spec.bgEnd}"/>`,
		"</linearGradient>",
		"</defs>",
		`<rect width="${SAMPLE_WIDTH}" height="${SAMPLE_HEIGHT}" fill="url(#bg)"/>`,
		`<rect x="64" y="56" width="${SAMPLE_WIDTH - 128}" height="${SAMPLE_HEIGHT - 112}" rx="28" fill="none" stroke="${spec.accent}" stroke-opacity="0.35" stroke-width="3"/>`,
		`<rect x="110" y="122" width="168" height="44" rx="22" fill="${spec.accent}" fill-opacity="0.22"/>`,
		`<text x="194" y="151" text-anchor="middle" font-family="Arial, sans-serif" font-size="22" font-weight="700" fill="${spec.accent}">${spec.badge}</text>`,
		`<text x="110" y="295" font-family="Arial, sans-serif" font-size="84" font-weight="700" fill="#F8FAFC">${spec.heading}</text>`,
		`<text x="112" y="360" font-family="Arial, sans-serif" font-size="34" fill="#CBD5E1">${spec.subheading}</text>`,
		`<rect x="110" y="420" width="360" height="10" rx="5" fill="${spec.accent}"/>`,
		`<rect x="490" y="420" width="180" height="10" rx="5" fill="${spec.accentSecondary}" fill-opacity="0.65"/>`,
		`<text x="${SAMPLE_WIDTH - 114}" y="151" text-anchor="end" font-family="monospace" font-size="26" fill="#94A3B8">${spec.timecode}</text>`,
		"</svg>",
	].join("");
}

async function renderSampleVisualFile(
	spec: SampleVisualSpec,
): Promise<{ file: File; thumbnailUrl: string }> {
	if (typeof document !== "undefined") {
		try {
			const canvas = document.createElement("canvas");
			canvas.width = SAMPLE_WIDTH;
			canvas.height = SAMPLE_HEIGHT;
			const ctx = canvas.getContext("2d");
			if (ctx) {
				const gradient = ctx.createLinearGradient(
					0,
					0,
					SAMPLE_WIDTH,
					SAMPLE_HEIGHT,
				);
				gradient.addColorStop(0, spec.bgStart);
				gradient.addColorStop(1, spec.bgEnd);
				ctx.fillStyle = gradient;
				ctx.fillRect(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);

				// Subtle decorative timeline grid bars
				ctx.fillStyle = "rgba(255, 255, 255, 0.04)";
				for (let x = 96; x < SAMPLE_WIDTH - 96; x += 96) {
					ctx.fillRect(x, 60, 2, SAMPLE_HEIGHT - 120);
				}

				// Frame border
				ctx.strokeStyle = spec.accent;
				ctx.globalAlpha = 0.35;
				ctx.lineWidth = 3;
				ctx.strokeRect(64, 56, SAMPLE_WIDTH - 128, SAMPLE_HEIGHT - 112);
				ctx.globalAlpha = 1;

				// Badge pill
				ctx.fillStyle = spec.accent;
				ctx.globalAlpha = 0.22;
				ctx.fillRect(110, 122, 170, 44);
				ctx.globalAlpha = 1;
				ctx.fillStyle = spec.accent;
				ctx.font = "bold 22px Arial, sans-serif";
				ctx.textBaseline = "middle";
				ctx.fillText(spec.badge, 140, 144);

				// Timecode
				ctx.fillStyle = "#94A3B8";
				ctx.font = "26px monospace";
				ctx.textAlign = "right";
				ctx.fillText(spec.timecode, SAMPLE_WIDTH - 114, 144);
				ctx.textAlign = "left";

				// Title & subtitle
				ctx.fillStyle = "#F8FAFC";
				ctx.font = "bold 84px Arial, sans-serif";
				ctx.fillText(spec.heading, 110, 280);

				ctx.fillStyle = "#CBD5E1";
				ctx.font = "34px Arial, sans-serif";
				ctx.fillText(spec.subheading, 112, 355);

				// Accent progress bars
				ctx.fillStyle = spec.accent;
				ctx.fillRect(110, 415, 360, 10);
				ctx.fillStyle = spec.accentSecondary;
				ctx.globalAlpha = 0.65;
				ctx.fillRect(490, 415, 180, 10);
				ctx.globalAlpha = 1;

				const blob = await new Promise<Blob | null>((resolve) =>
					canvas.toBlob(resolve, "image/png"),
				);
				if (blob) {
					const thumbCanvas = document.createElement("canvas");
					thumbCanvas.width = 320;
					thumbCanvas.height = 180;
					const thumbCtx = thumbCanvas.getContext("2d");
					let thumbnailUrl = "";
					if (thumbCtx) {
						thumbCtx.drawImage(canvas, 0, 0, 320, 180);
						thumbnailUrl = thumbCanvas.toDataURL("image/jpeg", 0.82);
					}
					return {
						file: new File([blob], `${spec.fileStem}.png`, {
							type: "image/png",
							lastModified: Date.now(),
						}),
						thumbnailUrl,
					};
				}
			}
		} catch {
			// Fall back to deterministic SVG when canvas rendering is unavailable.
		}
	}

	const svg = buildSampleSvg(spec);
	const file = new File([svg], `${spec.fileStem}.svg`, {
		type: "image/svg+xml",
		lastModified: Date.now(),
	});
	const thumbnailUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
	return { file, thumbnailUrl };
}

function buildSampleAudioFile(): File {
	const totalSamples = Math.floor(TOTAL_DURATION_SECONDS * AUDIO_SAMPLE_RATE);
	const samples = new Float32Array(totalSamples);
	const splitSample = Math.floor(CLIP_DURATION_SECONDS * AUDIO_SAMPLE_RATE);
	const fadeSamples = Math.floor(0.18 * AUDIO_SAMPLE_RATE);

	// Two gentle triads (C major for Scene 01, G major for Scene 02)
	const chordA = [261.63, 329.63, 392.0];
	const chordB = [196.0, 246.94, 293.66, 392.0];

	for (let i = 0; i < totalSamples; i += 1) {
		const t = i / AUDIO_SAMPLE_RATE;
		const inSecondHalf = i >= splitSample;
		const freqs = inSecondHalf ? chordB : chordA;
		let sum = 0;
		for (const f of freqs) {
			sum += Math.sin(2 * Math.PI * f * t);
		}
		const normalized = sum / freqs.length;

		let envelope = 1;
		if (i < fadeSamples) {
			envelope = i / fadeSamples;
		} else if (i > totalSamples - fadeSamples) {
			envelope = (totalSamples - i) / fadeSamples;
		} else if (Math.abs(i - splitSample) < fadeSamples / 2) {
			const dip = Math.abs(i - splitSample) / (fadeSamples / 2);
			envelope = 0.35 + 0.65 * dip;
		}
		samples[i] = normalized * envelope * 0.22;
	}

	const wavBlob = createWavBlob({
		samples,
		numChannels: 1,
		sampleRate: AUDIO_SAMPLE_RATE,
	});
	return new File([wavBlob], "sample-soundtrack.wav", {
		type: "audio/wav",
		lastModified: Date.now(),
	});
}

async function createGuestSampleProjectRecord(): Promise<string | null> {
	if (!storageService.isGuestMode()) return null;

	const clipDuration = mediaTimeFromSeconds({ seconds: CLIP_DURATION_SECONDS });
	const totalDuration = mediaTimeFromSeconds({ seconds: TOTAL_DURATION_SECONDS });

	const visuals = await Promise.all(SAMPLE_VISUALS.map(renderSampleVisualFile));
	if (!storageService.isGuestMode()) return null;

	const audioFile = buildSampleAudioFile();
	const assetsToSave: MediaAsset[] = [
		{
			id: SAMPLE_VISUALS[0].id,
			name: visuals[0].file.name,
			type: "image",
			file: visuals[0].file,
			url: "",
			width: SAMPLE_WIDTH,
			height: SAMPLE_HEIGHT,
			thumbnailUrl: visuals[0].thumbnailUrl,
		},
		{
			id: SAMPLE_VISUALS[1].id,
			name: visuals[1].file.name,
			type: "image",
			file: visuals[1].file,
			url: "",
			width: SAMPLE_WIDTH,
			height: SAMPLE_HEIGHT,
			thumbnailUrl: visuals[1].thumbnailUrl,
		},
		{
			id: "guest-sample-audio",
			name: audioFile.name,
			type: "audio",
			file: audioFile,
			url: "",
			duration: TOTAL_DURATION_SECONDS,
		},
	];

	for (const mediaAsset of assetsToSave) {
		await storageService.saveMediaAsset({
			projectId: GUEST_SAMPLE_PROJECT_ID,
			mediaAsset,
		});
	}
	if (!storageService.isGuestMode()) return null;

	const mainScene = buildDefaultScene({ name: "Main scene", isMain: true });
	const clip1 = {
		...(buildElementFromMedia({
			mediaId: SAMPLE_VISUALS[0].id,
			mediaType: "image",
			name: "Opening Cut",
			duration: clipDuration,
			startTime: ZERO_MEDIA_TIME,
		}) as Omit<ImageElement, "id">),
		id: "guest-el-clip-1",
	} satisfies ImageElement;

	const clip2 = {
		...(buildElementFromMedia({
			mediaId: SAMPLE_VISUALS[1].id,
			mediaType: "image",
			name: "Timeline Edit",
			duration: clipDuration,
			startTime: clipDuration,
		}) as Omit<ImageElement, "id">),
		id: "guest-el-clip-2",
	} satisfies ImageElement;

	const audioElement = {
		...(buildElementFromMedia({
			mediaId: "guest-sample-audio",
			mediaType: "audio",
			name: "Sample Soundtrack",
			duration: totalDuration,
			startTime: ZERO_MEDIA_TIME,
		}) as Omit<UploadAudioElement, "id">),
		id: "guest-el-audio-1",
	} satisfies UploadAudioElement;

	const captionStyleParams = {
		fontSize: 6,
		fontFamily: "Arial",
		fontWeight: "bold" as const,
		color: "#ffffff",
		textAlign: "center" as const,
		"background.enabled": true,
		"background.color": "#0B1117",
		"background.cornerRadius": 12,
		"background.paddingX": 28,
		"background.paddingY": 16,
		"transform.positionX": 0,
		"transform.positionY": 235,
	};

	const caption1 = {
		...(buildTextElement({
			startTime: ZERO_MEDIA_TIME,
			raw: {
				name: "Caption 1",
				duration: clipDuration,
				params: {
					...captionStyleParams,
					content: "Opening shot — drag clip edges to trim",
				},
			},
		}) as Omit<TextElement, "id">),
		id: "guest-el-caption-1",
	} satisfies TextElement;

	const caption2 = {
		...(buildTextElement({
			startTime: clipDuration,
			raw: {
				name: "Caption 2",
				duration: clipDuration,
				params: {
					...captionStyleParams,
					content: "Edit captions, drop your own files & export",
				},
			},
		}) as Omit<TextElement, "id">),
		id: "guest-el-caption-2",
	} satisfies TextElement;

	const textTrack: TextTrack = {
		id: "guest-track-captions",
		name: "Captions",
		type: "text",
		hidden: false,
		elements: [caption1, caption2],
	};

	const audioTrack: AudioTrack = {
		id: "guest-track-audio",
		name: "Audio",
		type: "audio",
		muted: false,
		elements: [audioElement],
	};

	mainScene.tracks.main.elements = [clip1, clip2];
	mainScene.tracks.overlay = [textTrack];
	mainScene.tracks.audio = [audioTrack];

	const now = new Date();
	const project: TProject = {
		metadata: {
			id: GUEST_SAMPLE_PROJECT_ID,
			name: "Sample Cut",
			thumbnail: visuals[0].thumbnailUrl || undefined,
			duration: getProjectDurationFromScenes({ scenes: [mainScene] }),
			createdAt: now,
			updatedAt: now,
		},
		scenes: [mainScene],
		currentSceneId: mainScene.id,
		settings: {
			fps: DEFAULT_FPS,
			canvasSize: { width: SAMPLE_WIDTH, height: SAMPLE_HEIGHT },
			canvasSizeMode: "preset",
			lastCustomCanvasSize: null,
			originalCanvasSize: null,
			background: { type: "color", color: "#0B1117" },
		},
		version: CURRENT_PROJECT_VERSION,
	};

	await storageService.saveProject({ project });
	return project.metadata.id;
}

/**
 * Ensures guest local storage has an editable sample project on first arrival,
 * or returns the most recently updated existing guest project.
 * Never writes when authenticated (Nimi Runtime storage mode).
 */
export async function ensureGuestEntryProject(): Promise<string | null> {
	if (!storageService.isGuestMode()) return null;
	if (pendingSeedPromise) {
		return pendingSeedPromise;
	}

	pendingSeedPromise = (async () => {
		try {
			const existing = await storageService.loadAllProjectsMetadata();
			if (!storageService.isGuestMode()) return null;
			if (existing.length > 0) {
				return existing[0].id;
			}
			return await createGuestSampleProjectRecord();
		} finally {
			pendingSeedPromise = null;
		}
	})();

	return pendingSeedPromise;
}

/**
 * Explicitly creates or recreates the guest sample project (e.g. from EmptyState).
 */
export async function createGuestSampleProject(): Promise<string | null> {
	if (!storageService.isGuestMode()) return null;
	return createGuestSampleProjectRecord();
}
