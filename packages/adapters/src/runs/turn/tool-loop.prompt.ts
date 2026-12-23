const NEXT_STEP = "Change the approach, ask the person, or say what blocks it.";

/** Added to a tool result once a repeat is half way to ending the run. */
export function repeatedCallWarning(failed: boolean, times: number): string {
  return `This call has now given the same ${failed ? "failure" : "result"} ${times} times in a row. ${NEXT_STEP}`;
}

/** Added when one tool keeps failing the same way whatever its input. */
export function repeatedToolFailureWarning(times: number): string {
  return `This tool has now given the same failure ${times} times in a row, whatever the input. ${NEXT_STEP}`;
}

/** Added once a short sequence of calls has failed the same way on two passes. */
export function failingCycleWarning(calls: number, passes: number): string {
  return `This sequence of ${calls} calls has now given the same failures ${passes} times in a row. ${NEXT_STEP}`;
}
