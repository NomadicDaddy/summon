# Summon Radio engine

Summon Radio turns a short JSON script into a video of the real Team Window. The player drives a
built Team Window through its own renderer, records what the renderer paints, and writes a
1920x1080, 24 frames a second mp4. When Summon changes, run the same script again to get an
up-to-date video, with no hand recording. Run this development tool from a Git checkout. The
Windows installer includes the Radio source files, and the player reads the checkout's Git
revision when it records a take.

## Prerequisites

- A checkout with a frozen install: `bun install --frozen-lockfile`.
- A Team Window build: `bun run build:team`.
- `ffmpeg` and `ffprobe` on `PATH`. They are a local prerequisite, installed from
  <https://ffmpeg.org/download.html>, and are never bundled.

Before creating output, the player checks for `ffmpeg`, `ffprobe`, the built Team Window and
the Electron executable. Prepare the checkout with the frozen install above.

## Running the player

```sh
bun run radio:play scripts/radio/demo-90s.json <new output folder>
```

The output folder must not exist yet. It receives:

- `radio.mp4`, the video;
- `frames/` and `frames.ffconcat`, the painted frames and how long each is held;
- `results.json`: every step with its time, selector and click point, the frame count, the
  ffprobe size, frame rate, frame count and duration, the Summon commit, dirty state and
  `dist/team/build.json`, and the SHA-256 of the launcher that ran. Every form of the run root
  and the user's home in it, in any case, is written as `<private form N>`;
- `ffprobe.json`, `ffmpeg.log` and the window's logs;
- `seats/<seat>/`, only when a stand-in seat didn't read Ready: that seat's runtime records and the
  stand-in's last words, kept before the run root is removed. Private paths are replaced as in
  `results.json`, which names each such seat's exit code, end reason and launch phase under
  `failedSeats`. Nothing is copied from another seat or through a link, and no file larger than 256 KiB.

A run fails, exits 1 and says why in `results.json` when any step fails, or when the file itself is
not 1920x1080 at 24/1 with a duration within one frame of the script's.

## The fabricated-store rule

Every run uses a new fabricated team, never a real one:

- The store is a new folder named `team-task-mackerel` inside the OS temp folder, outside the
  configured teams base (`SUMMON_TEAMS_HOME`, or `~/.summon`) and the default one. It is removed
  after the run.
- The store is written as fixture files that Summon's own validators accept. No registration or
  schedule write command runs, and the player's environment is never changed. Apart from the
  window's own writes from the operator's composer, only `post` and `move` steps write to the store
  during the take. They go through Summon's own locked Room and Board writers, in a child
  (`store-write.ts`) that first proves it is in this run's fixture store under this run's canary
  home. It refuses, with nothing written, unless:
    - the store is exactly `<run root>/team-task-mackerel`, and the run root is a direct child of
      the OS temp folder named `summon-radio-*` (both compared by real path);
    - there's no link or junction anywhere in the store, and the Room, Board and integrations folders
      resolve inside it;
    - `SUMMON_HOME` is the only `SUMMON_*` variable, in any letter case, and names the store;
    - the home is the run's canary.

    A `move` also needs `integrations/` absent or empty, because the Board's communication gate would
    otherwise reach the network. The child walks the store again after each write, and a new link or a
    change outside the step's own folder fails the step. Two kinds of folder are live and don't
    count: `runtime/<seat>/` for a roster seat, which holds the seats' own session files, and
    `runtime/team-window/`, the window's own folder and Electron profile, where it saves its mention
    cursor. A new top-level runtime file, a folder for any other name, and the window's other writes
    (`logs/`, runtime faults, `settings/`) still count. Seats take and drop lock files and Chromium
    churns its profile throughout a take, so in those live folders, and nowhere else, an entry
    removed between its folder's listing and its own read is left out of the walk instead of failing
    it. That includes the guard's own link walk when the write child or a stand-in runs it,
    which reads the roster only after proving the store is `storageRoot()`. When an entry
    vanishes anywhere else, such as another session's lock file, nothing is left out: the whole walk
    starts over, at most five times, and then fails. A walk given no roster at all fails at once; an
    empty roster still makes the window's folder live.

- When the take ends, and also after a failed step, the player reads the store back before the temp
  folder goes. The fixture Room events must be unchanged, byte for byte. Every later event must
  match its `send` or `post` in order, with none missing or extra. The Board must hold exactly the
  fixture cards, each in the script's final state for it, and `integrations/` must still be absent
  or empty. The seats' mail watchers create it empty, so its own folder entry isn't content, but
  anything inside it, or a file named `integrations`, fails the run.
  A move to `done` adds the operator's approval line to that card's history, as approving on the
  real Board does. It belongs to the run's own throwaway team, and a video must not present it as a real
  approval.
- A seat name registered in any real team is refused. Posts come only from the script's fictional
  seats or the operator.
- Every fictional seat is hibernated, so no seat's session can start, whatever the window does,
  unless the script asks for stand-in sessions (below).
  The window still runs each installed provider CLI's `--version` check, as it always does, when it
  loads and again whenever Maintenance opens; under the canary home below, those checks see no real
  configuration. When the run ends, the window's whole process tree is stopped, within 10 seconds,
  so no such check outlives it; a stop that cannot be confirmed fails the run. Script text may not contain `@` or `--`, so it cannot mention or command a seat.
- Before the window opens, a read-only child reads the store back through Summon's readers and the
  run stops on any difference. The window then runs with no `SUMMON_*` variable, off-screen, and
  the roster header names the team `task-mackerel`.
- Both of those processes run under a canary home inside the run's temp folder: `USERPROFILE`,
  `HOME`, `APPDATA` and `LOCALAPPDATA` point there, so `~/.summon` and every other home-relative
  default resolve to the temp copy, never to a real teams base. Each process's resolved home and
  teams base are checked and recorded under `isolation` in `results.json`. Anything written under
  the canary's `.summon` fails the run, with every path listed.
- Real team folders are only listed, never opened, and a listing error other than an absent base
  stops the run before anything is written. Their team folder and record file names must be the
  same after the run.

## Stand-in sessions

A script with `"sessions": "stand-in"` shows its seats live. Each row reads Ready with its own
status line, through a real session the window starts, and no provider runs. Every seat must be
`claude` or `codex` and have a `status`.

- The player compiles one stand-in program into the run root's `bin` folder as `claude.exe` and
  `codex.exe`, with `bin/stand-in.json` naming Bun and Summon's CLI. A stand-in runs only from that
  folder of a `summon-radio-*` run root in the OS temp folder, and answers `--version` as
  `<name> stand-in (Summon Radio)`. For a session launch it checks the store, its seat, the seat's
  provider and the launch's nonce. It then reports `summon --status idle "<status>"` once and waits,
  discarding its input. Any other call exits 2 and leaves the store as it was. Once the run root is
  proved, it also tries to save why it ended in `stand-in/<seat>/` beside the store.
- The window's `PATH` is built from scratch: `bin`, then the folders holding `pwsh` and `git`, then
  Windows' own. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` name empty folders in the canary home, and
  Grok and Kilo variables are dropped. Before the window opens and before each seat starts,
  `claude` and `codex` must resolve to exactly this run's unchanged stand-ins, and `grok` and `kilo`
  to nothing. With `bin` removed, none of the four may resolve.
- Seats are not hibernated. Their folder is `<run root>/projects/task-app`, and a Claude
  configuration folder, if any, must be inside the run root. verify-store checks both.
- Before recording, the player unchecks the three sidebar Display options in Maintenance. It starts
  each seat from its row's right-click menu, which runs Summon without selecting the seat. A
  selected seat's session header shows its folder, which is in the run root, so a stand-in script
  may not use a `select` step either. The player then waits until every row reads Ready with its
  line, and checks this again after every step. Before recording it moves the pointer, without a
  click, off the roster to the window's heading, which has no tooltip, and records that point as
  `standIn.pointer`. It also reads the whole document's
  markup, hidden elements included, and fails on any form of the run root or the user's home in
  text or in any attribute but `title`. A `title` is a native tooltip the screencast can't capture.
  The roster names each seat's folders in one, so those are counted in `results.json` instead. The
  roster's provider pill (`small.member-provider`) also copies its tooltip into `aria-label` for
  screen readers. On that element only, an `aria-label` equal to its `title` is counted the same
  way; any other `aria-label` holding a path fails. A failure names the form by its position and
  the element that holds it, never the path.
- When step 0 is `open teamRoom` at 0 s and the store's Room has posts, the player runs it before
  recording: auto-read then places the window's first marker. It waits, for at most 10 s, until
  the Room's read status reads "Read through #N · …". The page's first "No read marker yet." and
  the window's startup "outside readable history" line both keep it waiting,
  and a timeout names the last status read. Recording starts on the settled Room, and
  `results.json` marks the step `"prerecord": true`, since no frame shows its click.
- The player reaches the window only through its DevTools allowlist. The one read it adds is
  `DOM.getOuterHTML`, which returns markup and runs nothing. Live seats re-render the window
  between DevTools round trips, so a read whose node is gone (Chromium's -32000 "Could not find
  node with given id") starts again from a fresh document, for three attempts in all, and then stops the
  take naming the selector. Only Chromium's no-box answer, or an empty box, reads as not shown.
  Every other error stops the take and names its method, and input is never retried.
- Once the window's tree has stopped, any process still running from an exe under the run root
  fails the run with its pid, and the run root is left in place. A run root left behind, for that
  or because it couldn't be removed, is named as `%TEMP%\summon-radio-…`, never by its full path.

## Script format

```json
{
	"duration": 90,
	"store": {
		"seats": [{ "name": "juno", "provider": "claude", "expertise": "Release notes" }],
		"room": [],
		"board": [],
		"schedules": []
	},
	"steps": [{ "at": 0, "do": "open", "screen": "teamRoom" }]
}
```

`duration` is the video's length in seconds and must be later than the last step. The last frame is
held until then.

`store` describes the fabricated team:

- `seats`: one to eight, each with a `name`, a `provider` (`claude`, `codex`, `grok` or `kilo`),
  an `expertise`, an optional `domain` and an optional `status`, the line a stand-in seat reports.
- `room`: posts, oldest first, each with `from` (a seat's name or `operator`), `text`, `replyTo`
  (an earlier post's number, or `null`) and `minutesAgo`.
- `board`: cards, each with a `title`, `project`, `owner` (a seat), `state` (`backlog`, `ready`,
  `doing`, `blocked`, `review` or `done`) and `description`.
- `schedules`: each with an `owner`, `title`, `everyMinutes` and `prompt`. They are stored
  disabled.

`steps` run in order, each at `at` seconds into the video:

| Action   | Fields                    | What happens                                                    |
| -------- | ------------------------- | --------------------------------------------------------------- |
| `open`   | `screen`                  | Opens a screen and waits until it shows.                        |
| `close`  | `screen`                  | Closes it and waits until it is gone.                           |
| `select` | `seat`                    | Selects a roster seat. It never starts a session.               |
| `type`   | `target`, `text`, `cps`   | Clicks the target, then types at about `cps` per second.        |
| `send`   |                           | Clicks Send. The post goes to the fabricated room.              |
| `wait`   |                           | Nothing; holds the screen.                                      |
| `post`   | `from`, `text`, `replyTo` | A fictional seat's message appears in the Room during the take. |
| `move`   | `card`, `state`           | Moves the card with that title to another state.                |

Screens are `teamRoom`, `board`, `diary`, `repos` and `schedules`. The one target is `composer`.
Scripts name screens, seats, targets and card titles, never selectors or coordinates. An unknown
action, screen, seat or target, a step out of time order, typing that would run into the next step,
or an element that is not shown stops the run with the step named.

Typing keeps a person's rhythm rather than a fixed beat (scripts/radio/typing.ts). Letters inside a
word come quickly and unevenly, a word starts after a short pause, and a comma, colon or sentence
end takes longer. The rhythm is drawn from the text itself, so every take of a script types the same
way. The last character still lands at the plain rate's time, and a step's window is its character
count divided by `cps`, counting each character `Input.insertText` receives: an emoji is one, and a
combining accent is one of its own.

The Room is numbered before the run: the `store.room` posts are 1 to n, then each `send` and each
`post` takes the next number in step order. A `post` comes from a declared seat, never `operator`
(the operator's messages are typed and sent), and its `replyTo` is `null` or a lower number. A
`send` needs text typed into the composer since the last send. A `move` names a card title that
appears once in `store.board`, and must change the card's state.

During the take, each `send` and `post` must land with exactly the planned number, sender, text and
reply target, and each `move` with its new state, one revision up. When its screen is open, the
player then waits up to 3 seconds for that message or card to show. A write and its checks must
finish before the next step's time. `ryan-2min.json` uses both steps to show one card handed out,
built, reviewed and released.

Maintenance is refused by name. It opens as a modal over the roster and hides the team's name and
seats for as long as it is open.

Two screens need care in a video meant for others, and `demo-90s.json` leaves them out:

- `repos` lists the seats' working folder, `/projects/task-app`, which does not exist, so it
  shows a "no such file or directory" error with a real drive letter.
- `diary` is empty, because the store seeds no diary entries.

Selecting a seat also narrows the Board to that seat's cards, so open the Board before any `select`
to show the whole board.
