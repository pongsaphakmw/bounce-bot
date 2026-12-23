import { VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import type { LocalRecording } from "./local-recording.js";

/** A short run of decoded sound, one array per channel. */
export type AudioPiece = { channels: Float32Array[]; sampleRate: number };

/** A file chosen on this device, read a piece at a time. */
export type ImportSource = {
  name: string;
  date: number;
  seconds: number;
  pieces: () => AsyncIterable<AudioPiece>;
};

// Averages the input that falls inside each output sample, carrying the remainder across pieces.
function pcm16Converter() {
  let sum = 0;
  let filled = 0;
  return ({ channels, sampleRate }: AudioPiece) => {
    const ratio = sampleRate / VOICE_LIVE_SAMPLE_RATE;
    const frames = channels[0]?.length ?? 0;
    const out = new DataView(new ArrayBuffer((Math.ceil(frames / ratio) + 1) * 2));
    let length = 0;
    for (let frame = 0; frame < frames; frame++) {
      let value = 0;
      for (const channel of channels) value += channel[frame]!;
      value = Math.max(-1, Math.min(1, value / channels.length));
      for (let left = 1; left > 1e-9; ) {
        const take = Math.min(left, ratio - filled);
        sum += value * take;
        filled += take;
        left -= take;
        if (filled < ratio - 1e-9) continue;
        const sample = sum / filled;
        out.setInt16(length, Math.round(sample * (sample < 0 ? 0x8000 : 0x7fff)), true);
        length += 2;
        sum = 0;
        filled = 0;
      }
    }
    return new Uint8Array(out.buffer, 0, length);
  };
}

/** Saves a decoded file as a recording. Each piece is stored before the next is decoded. */
export async function importAudio(
  pieces: AsyncIterable<AudioPiece>,
  recording: Pick<LocalRecording, "write">,
  signal: AbortSignal,
) {
  const convert = pcm16Converter();
  for await (const piece of pieces) {
    if (signal.aborted || !(await recording.write(convert(piece)))) return;
  }
}
