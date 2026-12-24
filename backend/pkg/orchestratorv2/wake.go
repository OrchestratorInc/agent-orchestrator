package orchestratorv2

// DigestMarker starts a reply that goes to the user's background updates instead of their chat.
const DigestMarker = "[digest]"

// WakeEnding closes a wake: what the orchestrator writes after its last command, and when it notifies the user.
const WakeEnding = "What you write after your last command reaches the user in your chat. Lead with what is ready or what you need, with a link, then add what they should know before acting on it, such as a reviewer's comment that needs action or a risk. Say only what failed, what needs them, or the result they asked for: unless they asked, never list checks that passed, harmless non-events, or that nothing needs them. A check that was skipped is a risk: say so. Leave routine detail behind the link. If work is stuck until they answer, ask with your ask-the-user question tool (the ao tool server's ask_user, or your own, such as AskUserQuestion, if you do not have it), which notifies them. End with any other question in plain text; it only shows in the chat. Start it with " + DigestMarker + " to put it in their digest instead. If nothing here needs them, reply with only " + DigestMarker + ": they never see it."

// PRWatchNote follows a fired PR watch in a wake: whether the user hears about it.
const PRWatchNote = "The user does not see this. Tell them only if what they should do next has changed since your last message about this PR; otherwise reply with only " + DigestMarker + "."

// UserTurnNote ends what a wake adds to the user's own turn.
const UserTurnNote = "This is background for you, not for your reply: answer what the user wrote, and mention any of it only if they have to act on it."

// SubagentNote keeps the orchestrator quiet about partial results and has it give finished ones as answers.
const SubagentNote = "The user doesn't see this message or your subagents. If other parts of this work are still running, end with no text. Otherwise give them the answer itself, without saying how it was found."

// UserStartedLead heads the reports of tasks the user started themselves: context for the orchestrator only.
const UserStartedLead = "Context only: tasks the user started themselves. The user already knows about these; do not tell them about these tasks or reply about them unless they ask."
