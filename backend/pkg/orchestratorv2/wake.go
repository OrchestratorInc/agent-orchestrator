package orchestratorv2

// DigestMarker starts a reply that goes to the user's background updates instead of their chat.
const DigestMarker = "[digest]"

// WakeEnding closes a wake: what the orchestrator writes after its last command, and when it notifies the user.
const WakeEnding = "What you write after your last command reaches the user in your chat. Lead with what is ready or what you need, with a link, then add what they should know before acting on it, such as a reviewer's comment or a risk. Leave routine detail behind the link. If work is stuck until they answer, ask with your ask-the-user question tool (the ao tool server's ask_user, or your own, such as AskUserQuestion, if you do not have it), which notifies them. End with any other question in plain text; it only shows in the chat. Start it with " + DigestMarker + " to put it in their digest instead. If nothing here needs them, reply with only " + DigestMarker + ": they never see it."

// PRWatchNote follows a fired PR watch in a wake: whether the user hears about it.
const PRWatchNote = "The user does not see this. Tell them only if what they should do next has changed since your last message about this PR; otherwise reply with only " + DigestMarker + "."

// UserTurnNote ends what a wake adds to the user's own turn.
const UserTurnNote = "This is background for you, not for your reply: answer what the user wrote, and mention any of it only if they have to act on it."

// SubagentNote keeps the orchestrator quiet about partial results and has it give finished ones as answers.
const SubagentNote = "The user doesn't see this message or your subagents. If other parts of this work are still running, end with no text. Otherwise give them the answer itself, without saying how it was found."

// UserStartedLead heads the reports of tasks the user started themselves: context for the orchestrator only.
const UserStartedLead = "Context only: tasks the user started themselves. The user already knows about these; do not tell them about these tasks or reply about them unless they ask."

// UserSteerNote goes with a message the user sent while the orchestrator was doing background work.
const UserSteerNote = "The user sent this while you were doing background work they cannot see. Answer them first, now, before any other command that is not needed for the answer: write it as plain text, which they see in the chat, without " + DigestMarker + ". The chat already shows them you are working, so write nothing until you have the answer. Then finish the background work, and do not repeat the answer when you end it."

// RedeliveredNote ends a wake sent again because the user's message stopped it.
const RedeliveredNote = "This is being sent again: a message from the user stopped you while you were working on it, and that message has been answered. Check what you already did, do not repeat it, and finish the rest."

// ResumeNote ends a request of the user's sent again because a newer message of theirs stopped it.
const ResumeNote = "This is being sent again: a newer message from the user stopped you while you were working on it, and that message has been answered. Check what you already did and said, do not repeat it, and finish what is left, unless the newer message changed or cancelled it. The user sees what you write here. If nothing is left to tell them, reply only with " + DigestMarker + "."
