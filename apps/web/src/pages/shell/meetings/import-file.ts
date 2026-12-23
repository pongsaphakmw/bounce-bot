import type { ImportSource } from "@rakazo/core";
import { AudioSampleSink, BlobSource, Input, MP3, MP4, QTFF, WAVE, WEBM } from "mediabunny";

export type ImportProblem = "unreadable" | "noSound" | "unsupported";

/** Looks at a chosen file without decoding it. The sound is decoded later, a little at a time,
 * from slices of the file, so a long recording never sits in memory. */
export async function readRecordingFile(file: File): Promise<ImportSource | ImportProblem> {
  const open = () =>
    new Input({ source: new BlobSource(file), formats: [MP4, QTFF, MP3, WAVE, WEBM] });
  const input = open();
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return "noSound";
    if (!(await track.canDecode())) return "unsupported";
    // A file cut off in the middle still states its whole length.
    const seconds =
      (await input.getDurationFromMetadata([track])) ?? (await track.computeDuration());
    if (!(seconds > 0)) return "unreadable";
    const tagged = (await input.getMetadataTags()).date?.getTime();
    return {
      name: file.name,
      date: tagged && tagged > 0 ? tagged : file.lastModified || Date.now(),
      seconds,
      async *pieces() {
        const source = open();
        try {
          const sound = await source.getPrimaryAudioTrack();
          if (!sound) return;
          for await (const sample of new AudioSampleSink(sound).samples()) {
            let channels: Float32Array[];
            try {
              channels = Array.from({ length: sample.numberOfChannels }, (_, planeIndex) => {
                const data = new Float32Array(sample.numberOfFrames);
                sample.copyTo(data, { planeIndex, format: "f32-planar" });
                return data;
              });
            } finally {
              sample.close();
            }
            yield { channels, sampleRate: sample.sampleRate };
          }
        } finally {
          source.dispose();
        }
      },
    };
  } catch {
    return "unreadable";
  } finally {
    input.dispose();
  }
}
