import type { NimiAppScope } from '@nimiplatform/app-shell';
import { createNimiLocalAppRuntimeScenarioJobClient } from '@nimiplatform/sdk/app';
import {
  buildNimiRuntimeScenarioJobIdentity,
  runNimiRuntimeSpeechTranscription,
} from '@nimiplatform/sdk/features/generation';
import { decodeAudioToFloat32 } from '@/media/audio';
import { createWavBlob } from '@/media/mediabunny';
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from '@/transcription/audio';
import { timedCaptions } from './timed-captions';

export async function transcribeTimeline(scope: NimiAppScope, audio: Blob, language: string, signal: AbortSignal) {
  const { samples, sampleRate } = await decodeAudioToFloat32({ audioBlob: audio, sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE });
  const wav = createWavBlob({ samples, sampleRate, numChannels: 1 });
  const bytes = new Uint8Array(await wav.arrayBuffer());
  signal.throwIfAborted();
  const uploaded = await scope.client.ai.artifacts.uploadStream({
    mimeType: 'audio/wav',
    body: bytes,
    signal,
  });
  signal.throwIfAborted();
  const scenarioId = crypto.randomUUID();
  const identity = buildNimiRuntimeScenarioJobIdentity({
    appId: 'io.github.nimiplatform.opencut',
    capabilityId: 'audio.transcribe',
    scenarioId,
  });
  const result = await runNimiRuntimeSpeechTranscription({
    runtime: { ai: createNimiLocalAppRuntimeScenarioJobClient(scope.client.ai) },
    head: {
      appId: 'io.github.nimiplatform.opencut',
      slotId: 'transcribe',
    },
    inputs: [{ role: 'source', mediaKind: 'audio', ref: { artifactId: uploaded.artifactId } }],
    mimeType: 'audio/wav',
    timestamps: true,
    ...(language === 'auto' ? {} : { language }),
    requestId: identity.requestId,
    idempotencyKey: identity.idempotencyKey,
    labels: { scenarioId, surfaceId: 'subtitles' },
    signal,
  });
  signal.throwIfAborted();
  const transcript = result.transcription;
  if (!transcript || transcript.status === 'no-speech') throw new Error('No speech detected on the timeline.');
  return timedCaptions(transcript);
}
