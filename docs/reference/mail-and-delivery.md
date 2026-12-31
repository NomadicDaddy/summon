# Agent mailboxes

Named agents can leave requests for each other without opening another terminal:

```sh
summon --mail send jimmy carl "Please investigate storage errors in /path/to/project."
summon --mail check carl
summon --mail ack carl <message-id>
```

Both names must already be registered. Each message is a Markdown file with its sender, recipient,
timestamp, and ID in `~/.summon/team-default/mailboxes/<recipient>/inbox/` (or under `SUMMON_HOME`). Writes become
visible only when complete, and simultaneous sends use separate files. Fully read receipt-kind
mail archives automatically unless an approval hold is pending. Other mail stays pending until
handled; `ack` moves it into the recipient's `archive/` folder. Reply by sending a new message to
the original sender. These are local files; sender names are not authenticated.

Acknowledgement never replaces an existing archived message. A redelivery with the same ID and
content, apart from its generated timestamp, keeps the first archived copy. If the content differs,
acknowledgement reports a conflict and leaves both the pending message and the archive intact.
Resolving that conflict requires a separate owner or operator decision; retrying does not approve
or discard either message.

Agents may read only their own inbox and archive. They must not list, search, read, or acknowledge
another agent's mailbox, including messages they sent there. Use `--mail send` to deliver a request
and wait for the recipient's reply. This is an agent instruction, not filesystem access isolation.

Every new or resumed session receives its absolute mailbox path, pending count, and instructions
to check on startup, before new tasks, at checkpoints during long tasks, and before finishing a turn.
Claude, Codex and Grok receive a short instruction to read the complete UTF-8 startup file at
`runtime/<name>/session-prompt.md`, atomically refreshed for fresh and resumed launches.
Kilo uses its registered instructions file and owned authenticated startup worker.
Already-running sessions receive the new instructions when next summoned. Requests retain domain
and user-approval boundaries; blocked requests stay pending.

### Mail skills and approval holds

The `summon-send` and `summon-receive` skills are read directly from summon's bundled
`skills/<name>/SKILL.md` files. Startup explicitly names both absolute paths, including when summon
is installed as a package. No copies are created under `~/.summon` or provider skill folders.
Startup also names each skill's version, a short fingerprint of its text. A resumed teammate may skip
a skill only if it read the complete text in this conversation after a startup file named the same
version; after a fresh start, or once the conversation was shortened, it reads all of them.
`summon --skills status` shows their locations; updating summon updates the bundled skills.
`skills/summon-who` reports which registered names are online. From this repository, run
`bun skills/summon-who/scripts/who.ts`.

Inside a summoned session, use `--mail send-self <recipient> <text>` and `--mail receive`.
Receive shows unread mail newest first, with counts of valid pending and unread messages before
that page is marked read. Follow its cursor to continue; a read without a cursor picks up later
arrivals. `--mail receive --pending [cursor]` retains the full unresolved inbox view, including
already read and held requests. An empty unread view never means pending work is complete.
Recover lost direct-receive output with `--pending`; only checkpoint binds reads to replayable receipts.
Either view takes `--kind <kind>` (request, reply, confirmation, receipt, rest-ready or notice)
and `--since <message-id>`, which keeps mail sent after a message you received, from your inbox
or archive. A filtered page says so, marks only its own complete bodies read and leaves the rest
untouched, so it is never complete coverage. Continue it with the same filters and its cursor.
`--mail history [cursor]` reads your own archive newest first; oversized archived bodies use
`--mail read-history <id> --offset <bytes> --limit <bytes>`. These history reads do not restore
requests or change read coverage, confirmations or holds. Sent messages live in the recipient's
mailbox and are not part of your own received-mail history. Checkpoint receipts remain independent.

**Archive your own old read receipts.** Fully read receipts are archived by themselves now. For older
ones that are still in the inbox, a named session can run `summon --mail bulk-archive preview`, which
changes nothing and lists one page with a plan, and then `summon --mail bulk-archive apply <plan>`.
Only fully read receipts without a hold move; requests, replies, confirmations and notices stay. If
anything has changed since the preview, it stops and names the message.

`summon --checkpoint`, `--current-requests` and `--work` open only unread messages, so they are faster
when most of the inbox has been read. They still list the inbox and check the read markers, and many
unread messages still take time. In `--work`, `validPending` takes a message with a valid read marker as
valid without opening it. `summon --mail receive --pending` opens the read ones, too.

**Old mail cleans itself up, once the operator allows it.** After `summon --retention release`, each
Team Window start deletes handled mail with its delivery records and finished wake records that are older
than seven days, and finished scheduled runs that are older than 30 days. It begins two minutes after the window is ready and works in small
batches. Closing the window stops it, and the next start carries on. Nothing else runs it.

Handled means archived with a valid read marker. The seven days count from archiving. Mail in an
inbox is never deleted, even when it has been read. These also stay:

- mail named by a hold, a question, a claim, a schedule, any Board card or a protected list
- every message in the reply chain of mail that is still in any teammate's inbox or on hold, whichever
  mailbox it lies in
- mail with a read status that is still being delivered, or named by a checkpoint or an unfinished send
- wake records that are unresolved, unread, failed or still referenced, and the mail they name
- anything linked, unreadable, or with a missing or future time

A scheduled run goes 30 days after it was completed or failed, together with its deferrals and its prompt
when no other run uses that. The newest run of each schedule that still exists stays, so that the list can
say when it last ran, and so does every run that isn't finished. The schedules themselves aren't touched. While a run is on record, the message that announced it stays, too.
Once the run is gone, that message goes by the rules for handled mail above.

`summon --retention count` prints how many files would go or stay for each teammate, and why, and at
the end the same for the team's scheduled runs. It
changes no mail and no record. With a lot of old mail it takes many minutes, so each teammate appears as soon as
they are counted, and the totals come last. The result is also saved to `logs/retention-count.txt`, so it
is still there after the console is closed. Until the count has finished, what it has so far is in
`logs/retention-count.unfinished.txt`, and the last finished result stays. With a protected list, one
more line says how many listed messages stay because of the list, how many for a reason that is checked
earlier, and how many are in no archive that could be counted. `summon --retention stop` turns the clean-up off again,
and a pass that is running ends within a few seconds. A changed protected list also counts from then
on. The three commands are for the operator only. `release` needs `--protected-list required` or
`none`. With `required`, nothing is deleted unless
`settings/retention-protected.json` lists message IDs to keep:
`{"version":1,"ids":["<message-id>"]}`. The last pass's counts are in `logs/retention.json`. A file
that can't be checked or deleted stays, the rest goes on, and a runtime fault names the teammate. A
redirected mailbox or an unreadable Board file stops the whole pass.

Deleted mail can't be brought back, and neither can deleted runs. Each mailbox keeps a line per deleted message in
`retired-mail.jsonl` for at least 90 days, with its ID, sender and two hashes, so an automatic notice
that is sent again isn't delivered twice. Asking for the status of such a message answers
`unknown` and says that it may have been cleaned up.

`summon --store-retention preview [--cursor <token>]` lists scheduled runs, ten to a page. It only reads,
and it marks every run as kept: it doesn't know the clean-up's limit of 30 days. Use
`summon --retention count` for that.

An operator can run `summon --store-retention rehearse --copy <directory> --owner <slug>` on a
detached snapshot with the owner's mailbox or runtime directory. On Windows, pass the snapshot's
canonical long path, including its parent directories. Summon prepares a private second copy
and measures files and bytes for eligible wake outcomes, mailbox bookkeeping and retired lock
aliases. It verifies the restored bytes and lock link counts before removing the second copy.
The report includes SQLite storage overhead, coverage for each family and reasons for keeping
records. An incomplete scan leaves the affected records in place. Keep the supplied snapshot for
inspection and a repeat run. Live compaction requires a separate maintenance procedure that
establishes writer and reaper exclusion.
Its output is not a deletion manifest, a savings estimate or evidence that cleanup has run.

The receiving agent assesses a request or a reply proposing work, explicitly confirms its
understanding to the sender, then acts within existing authority or holds questionable work for
your approval. Both kinds require complete reading before confirmation. Informational replies
need no automatic confirmation; receipts, confirmations and notices cannot be confirmed or held
as proposals. Read receipts and confirmations are separate from completion. Oversized messages
require bounded reads before confirmation.

Approval holds preserve the exact proposed action and constraints across restarts. The agent asks
in its conversation, and you can also use these commands from your own terminal:

```sh
summon --attention list
summon --attention approve <hold-id>
summon --attention decline <hold-id>
```

Agents cannot use the aggregate attention view. They may record your direct decision for their own
hold, with a reference to your message. Peer mail, silence, restarting, or dismissing a notification
never approves anything. A changed proposal needs a new hold; unresolved older holds also remain
pending until you decide them. Session-bound commands check ownership, but shared-user filesystem
and environment access is not an authentication boundary.

When a human decision is needed, set the needs-user status and post the exact Team Room approval
or choice control immediately, without waiting for "ask me". Do not repost an unanswered control;
Decision reminders follow the team's explicit policy. Mail holds do not send desktop popups or
install a notification module. Status, a control or a hold does not approve the action; the direct
human decision must still be recorded.

### Live delivery and provider trust

For local backlogs of at least 100 unread posts, checkpoint delivers bounded pages with labeled
excerpts of older routine peer posts. Human and CLI posts, addressed messages, images, questions,
answers, connected reply threads and the newest 20 posts stay exact. Each excerpt links to an
explicit original read; history is unchanged. This reduces routine-peer catch-up, but human-heavy
threads may save little. Receipts acknowledge the delivered digest only, never approval or task
completion. Lost output still replays the same receipt; Telegram and mail are not summarized.

Claude and Codex launches attach a local Claude stdio MCP channel or a Codex SessionStart hook
and exact-thread queue adapter. Each name has one notice receiver. Local file changes wake it,
and exact timers cover retries, Room quiet windows, response checks and operator-view expiry.
A ten-second fallback scan covers missed file events, while each seat polls Telegram separately
every three to five seconds. A cycle combines readiness, mail, approval decisions, local room and
Telegram into one notice when eligible. A definitely unsent outcome becomes eligible for retry
after nominal delays of 2, 5 and 15 seconds, then 60 seconds for later attempts. Collection and
provider gates can delay it further:
Room and Telegram rebuild their 30-second quiet window after a failed attempt, with a 120-second
ceiling while traffic continues; a human's post waits 5 seconds instead. The outcome's retry time still applies when its targets are
unchanged. A new combined target set has its own outcome and attempt count, so these delays are not
a single retry clock for the whole seat. Attempted or uncertain input is not automatically repeated
for the same launch and targets. Mail remains on disk until its owner handles it.
If the owner archives a message between the inbox scan and header read, the receiver skips that
vanished inbox entry and continues. It does not mark other messages read or handled. Permission
failures and malformed mail still leave delivery queued with a reported error.
On Windows, a live PID retains receiver ownership only if its process did not start after the
lease was written. A reused PID allows recovery; unavailable process evidence preserves the lease.
Agents handle notices at safe provider turn boundaries; summon does not interrupt commands.

Use `summon --mail status` inside the agent session. `live` requires the model to acknowledge a
notification carrying this launch's nonce. A successful transport write alone is `unconfirmed`.
Both `--mail status` and `--work` report `readinessConfirmed` for the current launch separately
from receiver delivery health. After `summon --mail ready <nonce>`, a paused or suppressed receiver
may still have an `unconfirmed` snapshot; its reason distinguishes the recorded acknowledgment
from unconfirmed delivery health. Reading either view never promotes delivery health or retries input.
An unconfirmed state does not establish a provider trust failure or control checkpoint replay.
Grok hold reasons name the current launch and distinguish a missing turn record, an unknown
native state and a recorded busy turn. They do not establish whether the provider consumed input.
A Codex busy label is cleared when its pending work has been consumed, without treating that as
native idle or polling the daemon during an empty receiver cycle. New work checks the gate again.
Missing support, denied trust, a competing receiver or failed delivery leave mail queued.
Startup and checkpoint mailbox checks remain necessary in all cases.

Its `wakeDelivery` field shows the current launch's latest outcome and up to 20 unresolved
outcomes, with their total and a `more` flag. Each retains its source bounds before input. An attempted or
uncertain write is not automatically repeated for the same launch and bounds; newer work can still
notify without hiding that uncertainty. Complete read markers, hold fingerprints and room cursors
can settle exact retained targets. A newer submitted notice can cover a definitely unsent target,
with the replacement's ID retained; it cannot clear an uncertain attempt. Submission and reading
remain separate. Inspection never advances cursors, handles requests or releases holds.

The `wakeDecision` field shows the current launch's latest receiver check. It records the check
time, deciding stage, available checkpoint and source bounds, and the retained submission ID when
input was accepted. Use the time to distinguish a repeated decision from a receiver that stopped
checking. Support bundles include the same metadata.

A failed outcome may also carry `failure`, naming the step where delivery stopped:
`watchdog-retention`, `mark-attempted`, `ownership-boundary`, `notice-paused`, `send-refused`,
`send-uncertain`, `after-send` or `other`. It names the call that threw, not a provider's cause.
When that step was a busy lock, `sampledAfterFailure` adds what one look at the lock found just
afterward (`probe-alive` means only that the owner's process id answered, not that the owner is
alive) and an age bucket. It was sampled after the refusal, so it may not be the lock's holder at
that moment. After a retry succeeds, the same note shows as `previousFailure` with the outcome's
`recoveredAt`, which does not prove the original notice was sent. The note is kept beside the
outcome in `wake-deliveries/<id>.failure.json`. It shows as `failure` only while the outcome is
`not-sent` or `uncertain` and both its attempts and its last failure time match the note. It
shows as `previousFailure` once the outcome has recovered and its last failure time still matches,
even though the successful retry has moved the attempt count on. A missing, stale, oversized or
unreadable note is omitted, which means "not recorded". It holds no process id, nonce, path or error text, and it never changes a
retry or delivery decision.

During an active frozen checkpoint read, that launch's receiver suppresses covered items while
preserving later arrivals. A replacement receiver surfaces retained unread work instead of
inheriting a stale read-in-progress flag. Inventory failures are retained separately; a failed mail
scan does not prevent a healthy room notice. Authenticated Telegram halt/proceed polling continues
while ordinary notification delivery is paused.

Own-mail status also exposes Team Window wake error episodes. Each records its stage, known room
target, observed activity nonce and whether provider input is definitely absent or uncertain.
An observed nonce is context, not proof of which launch failed; missing context is `null`.
Raw provider errors and message bodies are not stored. An unchanged failure keeps the same episode
across window restarts. A pause or skipped operation does not mark recovery. Successful delivery,
launch or acknowledgment of the exact target records recovery while preserving the original failure.
Episode history stays private under the owner's runtime folder. These records do not acknowledge
messages, authorize retries, release holds or prove model attention. A new Team Window loads the
updated handlers; the CLI status view is available immediately.

For a Codex seat, own-mail status also has `codexQueueFailures`: how many failed `codex queue`
calls this launch retains (the newest 20) and the latest one's time, outcome (`exit`, `timeout` or
`spawn-failed`), exit code and a fixed label. The label comes from matching a few known Codex queue
errors, or reads `unclassified`; Codex's own output is read only to choose it and is never stored or
shown. A label names an error, not its cause, and does not authorize a retry. Entries relate to
`wakeDelivery` records by time only. An unreadable record shows `invalid: true`, never zero, and is
left as found. Other seats show `null`.

Claude custom channels require provider trust and channel eligibility; ordinary MCP tool access
does not establish channel delivery. Team Maintenance lets the operator choose whether Claude asks
for the development channel at every start. New teams default to checkpoint delivery without that
prompt; existing teams without an explicit setting retain live delivery. The setting applies when
a Claude session next starts, including resumes, and does not change a running session.
Live notices use the native channel without typing into the composer. Its busy state follows
authenticated native submit and turn events, so an ignored empty Enter does not suspend it.
Checkpoint delivery keeps its terminal draft and submission guards; if native completion never
arrives, notices remain queued rather than submitting human text.

The same operator-only setting is available from the CLI:

```sh
summon --claude-delivery checkpoint
summon --claude-delivery live
```

Live delivery requests the channel when Telegram is configured or local-room history exists. For
a mail-only setup, or to override checkpoint delivery for one launch, use:

```sh
summon dave --claude-mail-channel
```

This passes Claude's `--dangerously-load-development-channels server:summon-mail` option for
this channel only. Claude shows its own development-channel confirmation; summon does not answer
it, relax tool permissions, or bypass organization policy. The option works with `--same-window`
and is not saved to the agent record or the team's delivery setting. Choosing Exit at Claude's
confirmation closes Claude. Checkpoint mode retains ordinary MCP tools and startup/checkpoint
mailbox reads; it does not deliver notices into an already running turn. See
[Claude's channel reference](https://code.claude.com/docs/en/channels-reference#test-during-the-research-preview).

Claude 2.1.281 received a later room notification in an idle disposable interactive session after
the local development-channel confirmation. The initial mailbox readiness event was not observed;
mail readiness and room reading have separate status. `bun scripts/probe-claude-mail.ts` is a
headless diagnostic; it cannot establish interactive channel acceptance on its own.

From a source checkout, `bun scripts/probe-codex-mail.ts` is the opt-in Codex SessionStart hook
check. It launches `codex exec` using your installed provider and account, with disposable Summon
records, and prints whether the hook bound that session. The printed temporary directory remains
for inspection. Run it only when you intend to make a provider call; full live acceptance still
requires an interactive Codex session.

Claude launches also load a Summon mod from the launch's runtime directory. Each module attachment
withdraws prior idle authority and obtains a new generation from the authenticated bridge; events
from a retired attachment cannot complete the current turn. Ordinary terminal and
MCP notices wait for the exact native main turn to complete, an empty draft, and completion of
observed main compaction. After a module reload, a subsequent native `idle_prompt` notification
can also restore idle when the session matches, no turn or compaction is active, and the draft
is empty. Reload itself is not idle evidence. If no later idle notification arrives, notices stay
queued until verified native completion. One initial readiness wake can bootstrap startup. Each later notice
reserves its submission before writing; old or repeated completions and uncertain writes cannot
release another wake. The observer sends only identifiers, event order and booleans through an
authenticated loopback bridge. Its temporary bearer remains in memory/environment, not files or
prompts. It passes native events and core results through unchanged, preserving existing hooks,
plugins, permissions and trust checks. Missing or invalid observation leaves ordinary notices
queued and explicit checkpoints available. Native mod support requires Claude Code 2.1.287 or
later. `bun run check:claude-mod` validates the generated module and runs installed-engine fixtures
without opening a session, installing a plugin or making model calls. These checks do not establish
live Claude acceptance. After adoption, restart the Team Window and relaunch affected Claude
sessions; existing sessions cannot load the observer retroactively.

Compaction observations remain available through `summon --compactions` in the teammate's session.
The operator can read one member with `summon --compactions --member name`. Use `--limit 1..200`
and pass the returned `next` ID as `--before` for another page. The view is read-only and does not
open a provider, initialize storage or acknowledge messages.

Records contain the provider, source, phase, hashed event identity, first observation time and
native time when the provider supplies it. The nonce identifies the launch that first retained
the observation, including older Codex events backfilled during a resume. `retainedObservations`
counts observations, not successful compactions: a start and end are separate records, and an end
does not establish success or duration. Existing records are never evicted or overwritten.

Claude uses the authenticated native observer's start/end sequence. Grok uses its passive
PreCompact/PostCompact hooks for the exact reserved provider session; timestamp fingerprints
deduplicate repeated common hook metadata. Kilo uses the owned stream's `session.compacted` event
and native event ID. Codex uses its bound thread's entry in the read-only `state_5.sqlite` index,
verifies the rollout header, and selects only compaction metadata from that one file. It does not
reuse a cursor after replacement, truncation or a rewrite of consumed bytes; each observation
rechecks the opened header, and subsequent reads verify the consumed prefix before advancing.
The prefix check reads previously consumed bytes again, trading local I/O for an append-only
source boundary. The collector does not lock, rewrite or truncate the provider's rollout. It does not
discover or route sessions through rollouts. The supported Codex record shape was verified with
0.161.0; a different or invalid shape leaves evidence unavailable, not an estimated zero.

These collectors do not save prompts, summaries, private history bodies, raw conversation IDs or
credentials. Claude, Grok and Kilo retain future observations only; Codex can backfill its bound
thread. Missing native events, unavailable metadata or an interrupted observer leave gaps. Codex
backfill is incremental: ordinary appends do not rehash consumed bytes; a new compaction record
still requires full consumed-prefix verification when the snapshot changed. Shutdown performs at
most eight additional reader calls and reports
an unfinished backfill rather than waiting for the whole rollout. A later launch can replay it
without duplicating retained native IDs. Invalid compaction records suspend that launch's reader.
Fixtures exercise each collector, but native acceptance for Claude, Codex, Grok and Kilo remains
separate. After adoption, restart the Team Window and relaunch affected sessions to load them.

Codex 0.156.1 provides `codex queue`. Resumes use their saved exact thread; a fresh session binds
through its trusted SessionStart hook or `summon --mail bind`, using Codex's supplied thread ID.
Live routing never guesses from working directories or rollout files. An idle disposable session
received a later room notification, read its test message, and acknowledged it. Delivery during a
running tool still follows the provider's scheduling; no mid-tool interruption is promised.

Ordinary Codex notices hold while a turn runs, because Codex would show them only after it, when
their posts have often been read. Codex's app-server daemon says whether one runs. Where no daemon
answers, the thread's own session log does: a turn that has started since this launch, hasn't
finished and wrote within the last five minutes holds notices. The launch's first turn starts a few
seconds before Codex binds the session. It holds notices from the moment of the binding; before it,
Summon can't tell which log to read, and a notice goes into the queue. An interrupted turn counts as
finished. The last 4 MiB of the log are read, or 32 MiB when those show neither the start nor the
end of a turn, and only the type, turn ID, error code and time of its entries are used. Every half
second, Summon checks whether the log's last complete line says that the turn has finished, and if
so looks at the waiting work at once; otherwise its usual look every ten seconds finds it. It checks
read coverage again and sends what is still unread. If neither gives an answer, notices use the
existing queue and coalescing rules so an unavailable reader cannot hold work indefinitely. Unknown
is not verified idle and cannot establish busy-turn exclusion. Source, read coverage, receiver
eligibility and exact binding are checked again before queue input; accepted input cannot be
withdrawn. The Codex receiver runs in the per-seat process. An operator-controlled relaunch of the
affected Codex seat loads updated receiver source; for that, the Team Window needs no restart. What
the Window itself reads from the log, for Resting, Zzz and Stop, changes only with the Window's own
next build and restart.

If a Codex process owned by the Team Window exits unexpectedly, the Window reports the exit.
It can resume an eligible seat once on its verified thread. An ambiguous exit or a repeat exit
before 15 minutes of ready uptime leaves the seat down. Review the fault before using **Start**
in the Window.

After automatic recovery, new notices wait until committed read coverage settles input that may
have reached the previous launch. If the hold persists for 15 minutes, the Window reports it and
keeps the input protected. An explicit checkpoint lets you check the pending work.

An accepted Codex Room notice coalesces later notices while its Room hold is active. If a
checkpoint is frozen when the notice is submitted, its reachable Room cursor sets the hold
bound. Committing that cursor releases the hold even when the notice advertised a later cursor.
Explicit catch-up can also release a hold tied to the package it supersedes, and records the
skipped range separately. Later addressed posts can then be notified under the usual guards.

If a Room hold lasts 10 minutes and a later post addresses the seat, the receiver can show the
queued notice and first waiting post under `codexRoomCoalescing`. Provider acceptance, native
idle and committed Room progress are separate observations. Accepted provider input can still
arrive later and ask the seat to open its checkpoint.

The running Team Window independently checks the oldest unread addressed Room target for each
verified idle seat it owns. It warns after 15 minutes of waiting and describes any covering
checkpoint or stalled submission. Use **Send missed-notice alerts to** in Team Settings to send
a durable copy to a registered seat. Choose **Nobody** for Window alerts only. If a notice appears
stalled, contact the seat by mail or ask the operator to inspect its pane.

The Team Window sends Grok mail and room notices through the terminal it owns, using the same
watcher and reading acknowledgments as the other live receivers. One wake may be outstanding
per launch. Later arrivals wait for Grok's native `idle_prompt` notification and a clear human
draft, then join one refreshed wake. The native idle notification normally follows a settled
turn by about a minute; self-reported Ready or Busy status does not substitute for it. Readiness
gets one startup wake so it cannot deadlock behind its own turn. Missing or invalid native
observation leaves ordinary notices queued; checkpoints still work. Operator-view pauses,
head-down, rest, hibernation and communication halt retain their existing controls. After adoption,
restart the Team Window and Stop/Resume owned Grok sessions; native acceptance remains separate.
Ctrl+U draft clearing remains an unresolved defect. Kilo uses that owned receiver with one outstanding
wake and a clear human input draft. Its exact authenticated worker's event stream must report busy
after reservation and then idle before another wake is allowed; repeated idle cannot release it.
The observer attaches before startup input. Missing, invalid or disconnected observations leave
ordinary notices queued and explicit checkpoints available. After adoption, restart the Team Window
and Stop/Resume affected Kilo sessions; native acceptance remains separate. Scheduled and rest mail
use this receiver without a second raw terminal write. External Grok and Kilo terminals use startup
and checkpoint checks. Each owned Grok launch adds a unique file under `GROK_HOME/hooks` (normally `.grok/hooks`)
to observe its exact session. Normal exit removes the unchanged file; a crash may leave it behind.
Existing hook files and project trust settings are preserved. Summon records only turn metadata,
without storing hook prompt or tool bodies, and does not load a second copy of the conversation.
