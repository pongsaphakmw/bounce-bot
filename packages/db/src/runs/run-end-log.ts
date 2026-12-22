/** What the `run.finished` log line says about how the run's work ended. No content. */
export interface RunEndLog {
  /** How many times the open-steps reminder fired in the attempt that ended the run. */
  workPlanReminders?: number;
  /** The run's last look for a passed-over request before it ended. */
  requestCheck?: RequestCheck;
  /** The variant of each running experiment the run is judged for. */
  experiments?: Record<string, string>;
}

export interface RequestCheck {
  /** Parts of the person's request that were open. */
  open: number;
  /** Those the reply passed over; absent when no check model could tell. */
  missed?: number;
  /** The model was sent on with them. */
  continued: boolean;
}

export function runEndLogFields({
  workPlanReminders,
  requestCheck,
  experiments = {},
}: RunEndLog): Record<string, string | number | boolean | undefined> {
  return {
    "run.work_plan_reminders": workPlanReminders,
    "run.requests_open": requestCheck?.open,
    "run.requests_missed": requestCheck?.missed,
    "run.requests_continued": requestCheck?.continued,
    ...Object.fromEntries(
      Object.entries(experiments).map(([key, variant]) => [`experiment.${key}`, variant]),
    ),
  };
}
