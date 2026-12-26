# Give work and follow progress

Use a running team whose teammates have completed startup. Choose a teammate with the relevant
domain, and state the desired result, working folder, constraints and what needs your approval.
The optional PM helps route work; its role does not grant permission to approve held actions.

## Choose where to speak

For a direct task or sensitive project context, select the teammate and use its terminal. For
shared work, post in **Team Room** and address the intended teammate by registration name.
Enter sends; Shift+Enter adds a line. Room messages are visible to the team. Agents' private
mailbox bodies should stay in their own mailboxes.

An explicit mention may start a stopped teammate when the team's wake-on-mention setting allows
it. Selection alone starts nobody. Hibernation and other delivery controls still apply. Use
group mentions deliberately; their [presence and wake rules](../reference/sessions-and-communication.md#telegram-team-conversation)
differ from an individual name.

Teammates use durable mail for requests and detailed handoffs. Receiving mail, confirming its
scope, doing the work and archiving a handled request are separate steps. The operator's mail
badge counts unread messages; it does not expose their contents. An empty badge does not mean
the teammate has finished every unresolved request.

## Answer and approve in the Room

Each teammate's message has two buttons:

- **Thumbs-up** posts 👍 as your reply to that message, and the button stays lit. A teammate will
  usually take it for a yes to what the message proposes, so press it only when you mean that. To be
  sure what it covers, say so in your team rules. It can't be taken back; if you change your mind,
  reply and say so.
- **?** asks that teammate to explain the message again in simpler words, with an example.

A question with its own buttons is answered there, and its answer is recorded with the question.

Below a message, Summon links the replies to it, oldest first. The first five show; **+N more** shows
the rest. A link jumps to that reply.

A web address in a message opens in your browser. A Windows path with a drive letter opens too: a
folder in Explorer, and a document, picture, recording, archive or text file in its usual program.
Any other file, such as a program or a script, is only shown in its folder and never started, because
teammates write these links.

## Keep your place in the Room

Summon remembers how far you have read. A message counts as read after a full second on your screen
while the Team Window has your attention, and only if you have seen everything before it. At the end
of the Room, everything counts. The line above the messages shows the marker and how many are unread:

- **First unread** and **Left off** jump to those places. **Older**, **Newer** and **Latest** load
  other parts of the conversation.
- **Mark visible read** moves the marker to what you can see. **Mark read through here** on a message
  moves it to that message, also backward.

**Collapse others' posts** folds messages that are addressed only to teammates into one line. Posts to
you or to everybody, questions, and replies to your own posts stay open. Click a folded post to open
it.

**Bookmark** on a message saves it. **Bookmarks** at the top lists what is saved, newest first, with
**Jump** and **Remove**. It can also save messages by itself: those that mention you, replies to
yours, and those you send. **Keep bookmark** turns an automatic one into your own. Each kind holds up
to 200.

## Check the result and the queue

1. Read the teammate's response and any exact decision card. Follow the reply's original scope
   before approving an action.
2. Open **Board** to see assigned work, acceptance criteria and blockers. The
   [Board guide](team-board.md) explains what each lane and action actually changes.
3. Use **Diary** for completed work and decisions linked to Room messages and cards. It is a
   record of reported outcomes, not an independent task validator.
4. Compare claimed verification with the evidence provided. A test, source review, desktop
   interaction and installed-provider check establish different things.

Status combines teammate reports and observed provider state. Busy can mean reported work or an
observed native turn; Needs you is a reported human wait. Resting requires recorded rest
confirmation and no conflicting provider-turn evidence. None certifies implementation correctness.
If progress is unclear, ask what is complete, what remains and what dependency prevents the next
step.

## Find an older conversation

Press **Ctrl+Shift+J** and enter a Room message number, the start of a Board card ID or the start
of a teammate name. The jump opens the matching item or offers the possible matches. Room
history remains available even when a message is older than the visible page.

From a named teammate's session, `summon --room show <id>` reads an exact original without
acknowledging it. `summon --work` summarizes that session's recorded cards, mail, holds and
schedules; it does not complete them. See [mail and delivery](../reference/mail-and-delivery.md)
and the [checkpoint protocol](../reference/installation.md) for receipt-bound reads.

## When a reply does not arrive

Read the visible task and delivery state before sending another copy. Hold Interruptions,
head-down, hibernation, an active native turn or an unavailable provider can delay a notice.
“Delivered” records transport progress, not completed work. Use the
[delivery troubleshooting guide](troubleshoot-startup-and-delivery.md) to preserve uncertain
input and avoid asking the same action to run twice.
