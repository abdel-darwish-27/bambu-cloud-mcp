/**
 * How far a print submission got, for clients to branch on (never on message wording or plugin codes):
 * - not_sent: nothing was handed to the printer or cloud; safe to fix and retry.
 * - rejected: Bambu refused the job before anything was queued (e.g. -26, unsigned software); retrying the same
 *   route won't help.
 * - submitted: accepted for sending; the printer has not confirmed it yet.
 * - started: a fresh printer report shows this job preparing or running.
 * - unknown: a command may have reached the printer. Check status or Bambu Handy before sending again.
 */
export type PrintOutcome = "not_sent" | "rejected" | "submitted" | "started" | "unknown";

export function describePrintResult(job: string, reply: {
  ok: boolean;
  result?: unknown;
  route?: unknown;
  error?: unknown;
}): { message: string; failed: boolean; outcome: PrintOutcome } {
  if (reply.result === -26) {
    return { failed: true, outcome: "rejected", message: "Bambu rejected the print because the software is not signed (−26). No alternate route was attempted. Use Bambu Studio to send this job." };
  }
  if (reply.ok && reply.result === 0) {
    const route = reply.route === "cloud" ? "cloud" : "local upload with cloud record";
    return { failed: false, outcome: "submitted", message: `Print job '${job}' submitted via ${route}; the printer has not confirmed it started. Check get_status or Bambu Handy before sending again.` };
  }
  const code = typeof reply.result === "number" ? ` (code ${reply.result})` : "";
  const reason = reply.error === "bambu_agent 'print' timed out" ? " The agent timed out waiting for a reply." : "";
  return { failed: true, outcome: "unknown", message: `Print submission was not confirmed${code}.${reason} Check the printer or Bambu Handy before retrying; do not assume the job did not start.` };
}

/** True when a fresh status report shows this job preparing or printing. */
export function jobStarted(status: any, job: string): boolean {
  const state = String(status?.gcode_state ?? "");
  if (!["PREPARE", "RUNNING", "SLICING"].includes(state)) return false;
  const name = String(status?.subtask_name ?? "");
  return !name || name === job || name.replace(/(\.gcode)?\.3mf$/i, "") === job;
}
