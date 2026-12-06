/**
 * The process exit code for a run. One code per honest outcome (so a script can branch on it), plus the three failure
 * classes: usage (a caller mistake or bad config, sysexits EX_USAGE 64), auth (the bearer was rejected, EX_NOPERM 77),
 * and a catch-all error (1). A 202 is `Queued` (3), never success; a refusal is `Refused` (2), never retried.
 */
export enum ExitCode
{
    Executed = 0,
    Error = 1,
    Refused = 2,
    Queued = 3,
    ApprovalRefused = 4,
    ApprovalExpired = 5,
    Conflict = 6,
    Usage = 64,
    Auth = 77,
}
