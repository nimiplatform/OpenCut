import { Button } from "@/components/ui/button";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useEffect, useReducer, useRef, useState } from "react";
import { extractTimelineAudio } from "@/media/mediabunny";
import { useEditor } from "@/editor/use-editor";
import { TRANSCRIPTION_DIAGNOSTICS_SCOPE } from "@/transcription/diagnostics";
import { TRANSCRIPTION_LANGUAGES } from "@/transcription/supported-languages";
import type {
	CaptionChunk,
	TranscriptionLanguage,
} from "@/transcription/types";
import {
	isNimiConnectionRequiredResult,
	requireNimiRuntime,
	type NimiAppScope,
} from "@nimiplatform/app-shell";
import { transcribeTimeline } from "@/services/transcription/service";
import { storageService } from "@/services/storage/service";
import { useNimiShellState } from "@/nimi/shell-context";
import { insertCaptionChunksAsTextTrack } from "@/subtitles/insert";
import { parseSubtitleFile } from "@/subtitles/parse";
import { Spinner } from "@/components/ui/spinner";
import {
	Section,
	SectionContent,
	SectionField,
	SectionFields,
} from "@/components/section";
import { AlertCircleIcon, CloudUploadIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { DiagnosticSeverity } from "@/diagnostics/types";

const DIAGNOSTIC_BUTTON_VARIANT: Record<
	DiagnosticSeverity,
	"caution" | "destructive-foreground"
> = {
	caution: "caution",
	error: "destructive-foreground",
};

type ProcessingState =
	| { status: "idle"; error: string | null; warnings: string[]; modelIssue?: boolean }
	| { status: "processing"; step: string };

type ProcessingAction =
	| { type: "start"; step: string }
	| { type: "update_step"; step: string }
	| { type: "succeed"; warnings: string[] }
	| { type: "model_changed" }
	| { type: "fail"; error: string; modelIssue?: boolean };

const IDLE_STATE: ProcessingState = {
	status: "idle",
	error: null,
	warnings: [],
};

/* eslint-disable opencut/prefer-object-params -- React reducers must accept (state, action). */
function processingReducer(
	state: ProcessingState,
	action: ProcessingAction,
): ProcessingState {
	switch (action.type) {
		case "start":
			return { status: "processing", step: action.step };
		case "update_step":
			if (state.status !== "processing") return state;
			return { status: "processing", step: action.step };
		case "succeed":
			return { status: "idle", error: null, warnings: action.warnings };
		case "model_changed":
			return state.status === "idle" && state.modelIssue ? IDLE_STATE : state;
		case "fail":
			return { status: "idle", error: action.error, warnings: [], modelIssue: action.modelIssue };
	}
}
/* eslint-enable opencut/prefer-object-params */

export function Captions() {
	const [selectedLanguage, setSelectedLanguage] =
		useState<TranscriptionLanguage>("auto");
	const [processing, dispatch] = useReducer(processingReducer, IDLE_STATE);
	const containerRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const editor = useEditor();

	const {
		shell,
		scope: liveScope,
		snapshot,
		revoked = false,
	} = useNimiShellState();
	const needsModel = processing.status === "idle" && processing.modelIssue;
	useEffect(() => {
		if (!needsModel || !shell) return;
		const onSlotChange = ({ detail }: CustomEvent<{ slotId: string }>) => {
			if (detail.slotId === "transcribe") dispatch({ type: "model_changed" });
		};
		shell.addEventListener("nimi:slot-change", onSlotChange);
		return () => shell.removeEventListener("nimi:slot-change", onSlotChange);
	}, [shell, needsModel]);
	const mountedRef = useRef(true);
	const unmountControllerRef = useRef<AbortController | null>(null);
	const request = useRef<AbortController | null>(null);
	const requestScope = useRef<NimiAppScope | null>(null);
	const requestAbortReason = useRef<"user" | "session" | null>(null);
	const observedRequestScopeMatched = useRef(false);
	const requestingRuntime = useRef(false);
	useEffect(() => {
		const activeRequest = request.current;
		const boundScope = requestScope.current;
		if (!activeRequest || !boundScope) return;
		if (liveScope === boundScope) {
			observedRequestScopeMatched.current = true;
		}
		const sessionRevoked = revoked || snapshot.pendingRevocation;
		const sessionSignedOut =
			snapshot.identity.status === "signed-out" ||
			snapshot.identity.status === "unavailable";
		const scopeReplacedOrCleared =
			boundScope.signal.aborted ||
			(liveScope !== null && liveScope !== boundScope) ||
			(observedRequestScopeMatched.current && liveScope !== boundScope);
		if (sessionRevoked || sessionSignedOut || scopeReplacedOrCleared) {
			requestAbortReason.current = "session";
			activeRequest.abort();
		}
	}, [
		liveScope,
		revoked,
		snapshot.identity.status,
		snapshot.pendingRevocation,
	]);
	useEffect(() => {
		mountedRef.current = true;
		const unmountController = new AbortController();
		unmountControllerRef.current = unmountController;
		return () => {
			mountedRef.current = false;
			unmountController.abort();
			request.current?.abort();
			request.current = null;
			requestScope.current = null;
			requestAbortReason.current = null;
			observedRequestScopeMatched.current = false;
		};
	}, []);
	const isProcessing = processing.status === "processing";

	const activeDiagnostics = useEditor((e) =>
		e.diagnostics.getActive({ scope: TRANSCRIPTION_DIAGNOSTICS_SCOPE }),
	);

	const insertCaptions = ({
		captions,
	}: {
		captions: CaptionChunk[];
	}): boolean => {
		const trackId = insertCaptionChunksAsTextTrack({ editor, captions });
		return trackId !== null;
	};

	const handleGenerateTranscript = async () => {
		if (request.current || requestingRuntime.current || !mountedRef.current) return;
		if (!unmountControllerRef.current) {
			unmountControllerRef.current = new AbortController();
		}
		const unmountSignal = unmountControllerRef.current.signal;
		requestingRuntime.current = true;
		let runtimeGuard: Awaited<ReturnType<typeof requireNimiRuntime>>;
		try {
			if (storageService.isGuestMode() && editor.save.getIsDirty()) {
				try {
					await editor.save.flush();
				} catch (error) {
					console.error("Failed to flush local guest edits before AI captions:", error);
				}
			}
			if (!mountedRef.current || unmountSignal.aborted) {
				return;
			}
			runtimeGuard = await requireNimiRuntime({
				feature: "AI Captions",
				action: "ai",
				slotId: "transcribe",
				signal: unmountSignal,
			});
		} catch (error) {
			if (!mountedRef.current || unmountSignal.aborted) {
				return;
			}
			dispatch({
				type: "fail",
				error: error instanceof Error ? error.message : "Unable to connect to Nimi.",
			});
			return;
		} finally {
			requestingRuntime.current = false;
		}

		if (!mountedRef.current || unmountSignal.aborted) {
			return;
		}

		if (!runtimeGuard.ok) {
			if (isNimiConnectionRequiredResult(runtimeGuard) && runtimeGuard.prompted) {
				return;
			}
			dispatch({
				type: "fail",
				error:
					runtimeGuard.reason === "connecting"
						? "Connecting to Nimi… Try generating captions again in a moment."
						: "Nimi transcription is currently unavailable.",
			});
			return;
		}

		const scope = runtimeGuard.scope;
		const activeScene = editor.scenes.getActiveSceneOrNull();
		const activeProject = editor.project.getActiveOrNull();
		if (!activeScene || !activeProject) {
			dispatch({
				type: "fail",
				error: "No active project or scene to transcribe.",
			});
			return;
		}

		const controller = new AbortController();
		request.current = controller;
		requestScope.current = scope;
		requestAbortReason.current = null;
		observedRequestScopeMatched.current = liveScope === scope;
		const signal = AbortSignal.any([
			scope.signal,
			controller.signal,
			unmountSignal,
		]);
		const scene = activeScene;
		const projectId = activeProject.metadata.id;
		dispatch({ type: "start", step: "Extracting audio..." });
		try {
			const audioBlob = await extractTimelineAudio({
				tracks: scene.tracks,
				mediaAssets: editor.media.getAssets(),
				totalDuration: editor.timeline.getTotalDuration(),
			});

			signal.throwIfAborted();
			if (!mountedRef.current) return;
			dispatch({ type: "update_step", step: "Transcribing…" });
			const captionChunks = await transcribeTimeline(scope, audioBlob, selectedLanguage, signal);
			signal.throwIfAborted();
			if (!mountedRef.current) return;
			if (editor.project.getActiveOrNull()?.metadata.id !== projectId || editor.scenes.getActiveSceneOrNull()?.id !== scene.id) {
				throw new Error("The active project or scene changed. Generate captions again.");
			}
			if (!insertCaptions({ captions: captionChunks })) {
				dispatch({ type: "fail", error: "No captions were generated" });
				return;
			}

			dispatch({ type: "succeed", warnings: [] });
		} catch (error) {
			if (!mountedRef.current || unmountSignal.aborted) {
				return;
			}
			if (signal.aborted) {
				dispatch({
					type: "fail",
					error:
						requestAbortReason.current === "user"
							? "Transcription cancelled."
							: "The Nimi connection ended. Reconnect to generate captions.",
				});
				return;
			}

			const reason = error && typeof error === "object" && "reasonCode" in error
				? error.reasonCode : error instanceof Error ? error.message : "";
			const modelIssue = typeof reason === "string" && /^ai[-_](config|local[-_]configuration|model)[-_]/i.test(reason);
			dispatch({
				type: "fail",
				modelIssue,
				error: modelIssue
					? "Choose an available transcription model, then generate captions again."
					: error instanceof Error ? error.message : "Transcription failed.",
			});
		} finally {
			request.current = null;
			requestScope.current = null;
			requestAbortReason.current = null;
			observedRequestScopeMatched.current = false;
		}
	};

	const handleImportClick = () => {
		fileInputRef.current?.click();
	};

	const handleImportFile = async ({ file }: { file: File }) => {
		dispatch({ type: "start", step: "Reading subtitle file..." });
		try {
			const input = await file.text();
			const result = parseSubtitleFile({
				fileName: file.name,
				input,
			});

			if (result.captions.length === 0) {
				dispatch({
					type: "fail",
					error: "No valid subtitle cues were found in the subtitle file",
				});
				return;
			}

			dispatch({ type: "update_step", step: "Importing subtitles..." });

			if (!insertCaptions({ captions: result.captions })) {
				dispatch({ type: "fail", error: "No captions were generated" });
				return;
			}

			const nextWarnings = [...result.warnings];
			if (result.skippedCueCount > 0) {
				nextWarnings.unshift(
					`Imported ${result.captions.length} subtitle cue(s) and skipped ${result.skippedCueCount} malformed cue(s).`,
				);
			}

			dispatch({ type: "succeed", warnings: nextWarnings });
		} catch (error) {
			console.error("Subtitle import failed:", error);
			dispatch({
				type: "fail",
				error:
					error instanceof Error
						? error.message
						: "An unexpected error occurred",
			});
		}
	};

	const handleFileChange = async ({
		event,
	}: {
		event: React.ChangeEvent<HTMLInputElement>;
	}) => {
		const file = event.target.files?.[0];
		if (event.target) {
			event.target.value = "";
		}
		if (!file) return;

		await handleImportFile({ file });
	};

	const handleLanguageChange = ({ value }: { value: string }) => {
		if (value === "auto") {
			setSelectedLanguage("auto");
			return;
		}

		const matchedLanguage = TRANSCRIPTION_LANGUAGES.find(
			(language) => language.code === value,
		);
		if (!matchedLanguage) return;
		setSelectedLanguage(matchedLanguage.code);
	};

	const error = processing.status === "idle" ? processing.error : null;
	const warnings = processing.status === "idle" ? processing.warnings : [];

	return (
		<PanelView
			title="Captions"
			contentClassName="px-0 flex flex-col h-full"
			actions={
				<TooltipProvider>
					<div className="flex items-center gap-1.5">
						{!isProcessing &&
							activeDiagnostics.map((diagnostic) => (
								<Tooltip key={diagnostic.id}>
									<TooltipTrigger asChild>
										<Button
											variant={DIAGNOSTIC_BUTTON_VARIANT[diagnostic.severity]}
											size="icon"
											aria-label={diagnostic.message}
										>
											<HugeiconsIcon icon={AlertCircleIcon} size={16} />
										</Button>
									</TooltipTrigger>
									<TooltipContent>{diagnostic.message}</TooltipContent>
								</Tooltip>
							))}
						<Button
							type="button"
							variant="outline"
							size="sm"
							aria-label="Import subtitles"
						onClick={handleImportClick}
							disabled={isProcessing}
							className="items-center justify-center gap-1.5"
						>
							<HugeiconsIcon icon={CloudUploadIcon} />
							Import
						</Button>
					</div>
				</TooltipProvider>
			}
			ref={containerRef}
		>
			<input
				ref={fileInputRef}
				type="file"
				accept=".srt,.ass"
				className="hidden"
				onChange={(event) => void handleFileChange({ event })}
			/>
			<Section
				showTopBorder={false}
				showBottomBorder={false}
				className="flex-1"
			>
				<SectionContent className="flex flex-col gap-4 h-full pt-1">
					<SectionFields>
						<SectionField label="Language">
							<Select
								value={selectedLanguage}
								onValueChange={(value) => handleLanguageChange({ value })}
							>
								<SelectTrigger>
									<SelectValue placeholder="Select a language" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="auto">Auto detect</SelectItem>
									{TRANSCRIPTION_LANGUAGES.map((language) => (
										<SelectItem key={language.code} value={language.code}>
											{language.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</SectionField>
					</SectionFields>

					<Button
						type="button"
						className="mt-auto h-auto min-h-9 w-full whitespace-normal px-2 py-2 leading-tight"
						onClick={handleGenerateTranscript}
						disabled={isProcessing || activeDiagnostics.length > 0}
					>
						{isProcessing && <Spinner className="mr-1" />}
						{isProcessing ? processing.step : "Generate AI captions"}
					</Button>
					{isProcessing && request.current && (
						<Button
							onClick={() => {
								requestAbortReason.current = "user";
								request.current?.abort();
							}}
							variant="outline"
						>
							Cancel transcription
						</Button>
					)}
					{error && (
						<div role="alert" className="bg-destructive/10 border-destructive/20 rounded-md border p-3">
							<p className="text-destructive text-sm">
								{error}
							</p>
							{needsModel && shell && (
								<Button type="button" variant="text" onClick={() => shell.openCenter({ section: "models", slotId: "transcribe" })}>
									Choose transcription model
								</Button>
							)}
						</div>
					)}
					{warnings.length > 0 && (
						<div className="rounded-md border border-amber-500/20 bg-amber-500/10 p-3">
							<ul className="space-y-1 text-sm text-amber-700">
								{warnings.map((warning) => (
									<li key={warning}>{warning}</li>
								))}
							</ul>
						</div>
					)}
				</SectionContent>
			</Section>
		</PanelView>
	);
}
