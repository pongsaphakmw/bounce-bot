/** One call of the run's latest steps and the fingerprint of its answer, once it has one. */
export type LoopStep = { key: string; name: string; response?: number; result?: string };

export const FAILED_RESULT = "failed:";
/** Passes of a failing sequence before the bot is told, and before the run is stopped. */
export const CYCLE_WARNING_PASSES = 2;
export const CYCLE_STOP_PASSES = 3;
const CYCLE_LENGTHS = [2, 3];
export const LOOP_STEPS_KEPT = Math.max(...CYCLE_LENGTHS) * CYCLE_STOP_PASSES;

/**
 * The sequence of two or three calls the newest steps keep repeating, every answer failed and
 * unchanged: its length in calls and how many of the newest steps follow it. Only steps of one
 * call per model response count, so parallel calls and a script's calls never make a sequence.
 * The newest step may still be waiting for its answer.
 */
export function failingCycle(
  steps: readonly LoopStep[],
): { length: number; steps: number; calls: LoopStep[] } | undefined {
  for (const length of CYCLE_LENGTHS) {
    let followed = 0;
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index]!;
      const newest = index === steps.length - 1;
      const later = steps[index + length];
      const shares = (other?: LoopStep) =>
        step.response !== undefined && other?.response === step.response;
      if (shares(steps[index - 1]) || shares(steps[index + 1])) break;
      if (!step.result?.startsWith(FAILED_RESULT) && !(newest && step.result === undefined)) break;
      if (later && (later.key !== step.key || (later.result ?? step.result) !== step.result)) break;
      followed += 1;
    }
    const calls = steps.slice(-length);
    // One call repeated is the single-call limit's to count.
    if (
      followed >= length * CYCLE_WARNING_PASSES &&
      new Set(calls.map((call) => call.key)).size > 1
    )
      return { length, steps: followed, calls };
  }
  return undefined;
}
