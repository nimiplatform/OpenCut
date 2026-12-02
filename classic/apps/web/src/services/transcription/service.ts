import type { NimiAppScope } from '@nimiplatform/kit/auth/app';
import { runRuntimeSpeechTranscribe } from '@nimiplatform/kit/features/generation/runtime';
import { createNimiLocalAppRuntimeScenarioJobClient } from '@nimiplatform/sdk/app';
import { decodeAudioToFloat32 } from '@/media/audio';
import { createWavBlob } from '@/media/mediabunny';
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from '@/transcription/audio';
import { timedCaptions } from './timed-captions';

export async function transcribeTimeline(scope: NimiAppScope, audio: Blob, language: string, signal: AbortSignal) {
  const { samples, sampleRate } = await decodeAudioToFloat32({ audioBlob: audio, sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE });
  const wav = createWavBlob({ samples, sampleRate, numChannels: 1 });
  const bytes = new Uint8Array(await wav.arrayBuffer());
  signal.throwIfAborted();
  const result = await runRuntimeSpeechTranscribe({
    runtime: { ai: createNimiLocalAppRuntimeScenarioJobClient(scope.client.ai) },
    appId: 'io.github.nimiplatform.opencut',
    surfaceId: 'subtitles',
    scenarioId: crypto.randomUUID(),
    audio: { type: 'bytes', bytes, mimeType: audio.type },
    timestamps: true,
    ...(language === 'auto' ? {} : { language }),
    signal,
  });
  signal.throwIfAborted();
  if (!result.ok) throw result.error;
  const transcript = result.output.transcription;
  if (!transcript || transcript.status === 'no-speech') throw new Error('No speech detected on the timeline.');
  return timedCaptions(transcript);
}
