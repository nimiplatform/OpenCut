import type { NimiLocalAppSpeechTranscript } from '@nimiplatform/sdk/app';
import { DEFAULT_WORDS_PER_CAPTION } from '../../transcription/caption-defaults.ts';

// Some transcribers add punctuation only to the full transcript. Keep it in the
// preceding cue when the timed words align with that text.
function wordOffsets(transcript: NimiLocalAppSpeechTranscript): number[] | null {
  let cursor = 0;
  const offsets = [];
  for (const word of transcript.words) {
    const token = word.text.trim();
    const index = transcript.text.indexOf(token, cursor);
    if (index < 0 || !/^[\p{P}\s]*$/u.test(transcript.text.slice(cursor, index))) return null;
    offsets.push(index);
    cursor = index + token.length;
  }
  return /^[\p{P}\s]*$/u.test(transcript.text.slice(cursor)) ? offsets : null;
}

export function timedCaptions(transcript: NimiLocalAppSpeechTranscript) {
  const captions = [];
  const offsets = wordOffsets(transcript);
  for (let first = 0; first < transcript.words.length;) {
    let next = first + 1;
    while (next < transcript.words.length && next - first < DEFAULT_WORDS_PER_CAPTION
      && transcript.words[next].startSeconds - transcript.words[next - 1].endSeconds < 0.65) next++;
    const words = transcript.words.slice(first, next);
    const separator = /^(zh|ja)\b/i.test(transcript.language) ? '' : ' ';
    const text = offsets
      ? transcript.text.slice(first === 0 ? 0 : offsets[first], offsets[next]).trim()
      : words.map(word => word.text.trim()).join(separator);
    const startTime = words[0].startSeconds;
    captions.push({ text, startTime, duration: words.at(-1)!.endSeconds - startTime });
    first = next;
  }
  return captions;
}
