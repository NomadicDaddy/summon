# Named-agent schedules

`summon --schedule summary` is a read-only view of unfinished runs, due jobs and their last
recorded deferral, upcoming jobs and paused jobs. It omits prompts and completion evidence,
shows at most 20 items per section with total counts, and identifies the machine-local time zone.
Use `--schedule list` for all records and `--schedule run <id>` for a run's authoritative scope.
The existing rest gate now identifies the unfinished run or due schedule blocking readiness;
reading diagnostics does not resolve it. Team Window processes need a restart after activation
to load the improved rest diagnostics. No checkpoint migration is required by these CLI additions.

Agents can create, pause and resume their own interval jobs without operator approval.
The operator can manage any registered owner's jobs. From a named session or the operator
terminal in the intended team, use PowerShell (agents use their own name as owner):

```powershell
$job = @{ owner = 'reviewer'; title = 'Review new commits'; everyMinutes = 120; prompt = 'Review new commits in the explicitly agreed repositories; report evidence without changing files.' }
summon --schedule create ($job | ConvertTo-Json -Compress)
summon --schedule list
summon --schedule pause <schedule-id>
summon --schedule resume <schedule-id>
summon --schedule delete <schedule-id>
```

The owner or the operator can delete a schedule after all of its runs are complete or failed.
Its run history remains available in `--schedule list` and `--schedule run <run-id>`.
`--schedule summary` shows up to 20 recent runs whose schedules were deleted.

To change only future instructions, read the current prompt with `--schedule list`, then use
`summon --schedule update-prompt <schedule-id> <json>`. The JSON contains exactly
`expectedPrompt` (the prompt you just read) and `prompt` (the replacement, 1–8000 characters).
For literal multiline text, author that JSON as a UTF-8 file and replace `<json>` with
`--body-file <path>`. Only the owner or operator can update it; a concurrent prompt change
refuses the write, so read it again before retrying. The schedule keeps its identity, owner,
title, cadence, due date, enabled state and deferral. Existing run prompts and results remain
unchanged; only subsequently dispatched runs receive the replacement instructions. This command
does not dispatch work or restart a session. The replacement must stay within authorized scope.

Use an existing registered owner and a prompt containing the complete authorized scope. No
schedules are installed by default. A running Team Window checks due work every two seconds;
only its own running, awake agent with an explicit idle status is eligible. Busy, needs-user,
hibernated, unknown-status, and external-terminal sessions wait. Ordinary stopped sessions also
wait; sessions explicitly stopped through Zzz can resume for scheduled work as described below.
Closing the window or halting communications stops dispatch. Each named team has
independent storage. Restart the full Team Window to load scheduler implementation updates.

## Team drains and quiet windows

In the selected team, the operator can use `summon --admission drain begin`. It returns
a drain ID. New eligible schedule claims and Summon-managed commit checks wait at their next
start boundary. The operator can acknowledge that drain with `--admission drain ack <id>`
once the recorded work has reached its boundary, then resume with `--admission drain clear <id>`.
The command does not stop a process that is already running.

For a timing-sensitive slot, the operator or registered Steward records
`summon --admission quiet begin <seat> <grant-id> <run-id>` after issuing the slot grant and
before the seat acquires its lease. That opens the admission window immediately. The owning
launch acquires the slot for that run and records `--admission quiet start <grant-id> <lease-id>`
before commencing the workload. The operator or Steward clears the window with
`--admission quiet clear <grant-id>` once the lease has settled. A managed hook that belongs
to the quiet workload supplies that exact lease through `SUMMON_WORK_LEASE`.
If the owning launch is gone and the lease is still held, inspect `summon --slot status`.
After verifying the workload has exited, the operator can settle the exact lease with
`summon --slot override <slot> <lease-id> <settlement-evidence>`. The operator or Steward can
then clear the quiet window.

`summon --admission status` identifies waiting boundaries and reports drain request to
acknowledgement, slot request to grant, grant to START, and observed overlap in separate fields.
Overlap counts time between positive observations of in-flight work. It can be zero if there
was only one sample. The records contain seat, launch, work and window identifiers and times.
If an enabled team loses its admission state, restore the recorded state before continuing.
If a failed admission-state write leaves a finished schedule listed in flight, the entry
continues to block drain acknowledgement and quiet START while its recorded Window process lives.
If a commit hook's shell is killed, the checks it started can keep running. On Windows, Summon
keeps that hook in flight until they exit, and also while it cannot read the process list: then it
says it cannot verify the exit, and the command can be tried again. A check is found through the
process the shell started for it, so one whose own parent has exited too is not seen. That includes
every check when the `bun` on PATH is itself a shell script that hands over to Bun. After an
interrupted commit, make sure its checks have exited before you rely on a quiet window.

A delayed schedule keeps its cadence and its due time. It claims the occurrence through the
ordinary scheduler when the boundary clears. Git launched outside a Summon seat follows the
ordinary pre-commit path, as does Git with stale seat variables when its selected team has no
active window. The managed path runs `.githooks/pre-commit-first` before the leak guard
and fast checks once the Smokestack delivery includes that extension. An older Window continues
to use its current scheduler until it loads a build with work admission.

Missed intervals coalesce into one run. The next due time is the first original interval after
dispatch, so a late delivery does not shift the schedule's stored cadence. Already shifted
schedule times remain as stored; this change does not restore an earlier phase. A schedule
cannot dispatch another run until its preceding run is explicitly complete or failed. Durable
claims prevent competing processes from sending the same occurrence twice. Mail goes only to
the recorded owner; each provider's launch receiver delivers its notice. Kilo and Grok use only
the terminal owned by this Team Window. This does not create a provider-native cron job.

The owner verifies the authoritative prompt with `summon --schedule run <run-id>`, then records
`summon --schedule complete <run-id> "evidence"` or `summon --schedule fail <run-id> "reason"`.
Only the owner or operator can resolve it. Reading mail, acknowledging a checkpoint, or
archiving a request never marks a run complete. Final evidence cannot be overwritten.

To defer an already delivered run, the owner uses
`summon --schedule request-deferral <run-id> <ISO-date-with-offset>` to post a Room approval.
After the operator answers Yes, the owner runs
`summon --schedule defer <run-id> <ISO-date-with-offset> <answer-id>` with the same time and
the ID of the answer. The operator can use `defer` directly without an answer ID.
The run keeps its original due time, scope and identity. The activity, Board, mail and Room
checks for rest still apply. At the deferred time the rest scan can wake the owner for the
existing run. A running owner outside rest sees it in the schedule views.

Deferrals are stored separately from the schedule state in the selected team's
`schedules/run-deferrals.json`. A previously started or rolled-back Team Window can keep reading
the schedule state. It treats the run as immediately outstanding until a version with support
for deferrals starts. Keep the separate file through rollback so its decisions are available
after upgrading again.

Interrupted delivery becomes `uncertain`, blocks the next occurrence, and reports an error.
Inspect the owner's delivery and work evidence before resolving it; do not blindly repeat the
task. A terminal-notification error can leave durable mail in `delivered` state. Pausing a
schedule prevents future dispatch but does not cancel delivered work. Listing schedules shows
the persisted history; agents can list only their own jobs and runs. Uncertain runs are never
automatically retried, and this first version does not offer calendar/cron expressions or a GUI
schedule editor.
`summon --schedule list` also exposes a due schedule's last recorded `deferred` reason,
original `dueAt`, and `observedAt` (epoch milliseconds when that reason was first recorded).
Reasons distinguish busy/needs-user or missing activity, a session not running in this window,
notification pause/head-down, hibernation, communications pause and an unfinished prior run.
The explanation updates when the reason changes and clears on dispatch or schedule pause/resume.
It reflects the last scheduler evaluation that changed the reason, not a live availability promise;
a stopped Team Window cannot refresh it. Deferral never advances the due date or completes work.
