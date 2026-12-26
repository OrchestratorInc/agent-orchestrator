package orchestratorv2

// DigestMarker starts a reply that goes to the user's background updates instead of their chat.
const DigestMarker = "[digest]"

// WakeEnding closes a wake: how the orchestrator says what the user hears of it.
const WakeEnding = "End this wake with one finish_wake call (the ao tool server) after your last command, then write nothing more. Set show to now for what they should read now, ask for a question that needs their answer, digest for something that can wait, or silent if nothing here needs them. If the user asked for this, use silent only while other parts of it are still running, or when they asked to hear only about something that did not happen. In text, lead with what is ready or what you need, with a link, then add, in a sentence, only what would change what they do, such as a reviewer's comment or a risk. Leave routine detail behind the link. If work is stuck until they pick between options, ask with your ask-the-user question tool (the ao tool server's ask_user, or your own, such as AskUserQuestion, if you do not have it) first, with the context in it, and don't repeat it in text: if there is nothing else to say, use silent. If you do not have finish_wake, your final reply is what they read, and replying with only " + DigestMarker + " keeps the wake silent."

// WakeReminder asks again about a wake that ended without a choice.
const WakeReminder = "Call finish_wake for this wake key now, then write nothing more. Do no other work. If you do not have finish_wake, reply with what the user should read, or with only " + DigestMarker + " if nothing needs them."

// PRWatchNote follows a fired PR watch in a wake: whether the user hears about it.
const PRWatchNote = "The user does not see this. Tell them only if what they should do next has changed since your last message about this PR; otherwise end this wake silently."

// UserTurnNote ends what a wake adds to the user's own turn.
const UserTurnNote = "This is background for you, not for your reply: answer what the user wrote, and mention any of it only if they have to act on it."

// SubagentNote keeps the orchestrator quiet about partial results and has it give finished ones as answers.
const SubagentNote = "The user doesn't see this message or your subagents. If other parts of this work are still running, end this wake silently. Otherwise give them the answer itself, not the whole report unless they asked for one, without saying how it was found."

// UserStartedLead heads the reports of tasks the user started themselves: context for the orchestrator only.
const UserStartedLead = "Context only: tasks the user started themselves. The user already knows about these; do not tell them about these tasks or reply about them unless they ask."
