import type { LanguageCode } from "./languages";

export type TranscriptionLanguage = LanguageCode | "auto";

export interface CaptionChunk {
	text: string;
	startTime: number;
	duration: number;
}
