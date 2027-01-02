package orchestratorv2

// DigestMarker starts a reply that goes to the user's background updates instead of their chat.
const DigestMarker = "[digest]"

// The tags that open a wake's final reply on a host that reads them, with DigestMarker.
const (
	NowTag    = "[now]"
	AskTag    = "[ask]"
	SilentTag = "[silent]"
)

const askInCard = "ask with your ask-the-user question tool (the ao tool server's ask_user, or your own, such as AskUserQuestion, if you do not have it), which notifies them. Keep it to one short sentence, with any background in its context field or, without one, right after the question, and don't repeat it in your reply: if there is nothing else to say, "

const offerReplies = " If your reply asks something that can wait and has 2 to 4 concrete answers, call suggest_replies with them right before you write it, if you have that tool."

// WakeEnding closes a wake on a host that reads only DigestMarker, as Cloud does.
const WakeEnding = "Your final reply, after your last command, decides what the user hears of this wake. Plain text: they read it in their chat now. " + DigestMarker + " and then text: it can wait, so it goes to their digest, and is dropped while the digest is off. Only " + DigestMarker + ": nothing here needs them, and they see nothing. If the user asked for this, reply with only " + DigestMarker + " just while other parts of it are still running, or when they asked to hear only about something that did not happen. For text: " + ReplyRule + " If work is stuck until they answer, " + askInCard + "reply with only " + DigestMarker + "." + offerReplies

// TaggedWakeEnding closes a wake on a host that reads every tag.
const TaggedWakeEnding = "Your final reply, after your last command, decides what the user hears of this wake. Start it with one tag, which they never see: " + NowTag + " for what they should read now, " + AskTag + " for a question that needs their answer, " + DigestMarker + " for something that can wait, or " + SilentTag + " and a short reason, which is only logged, if nothing here needs them. If the user asked for this, use " + SilentTag + " only while other parts of it are still running, or when they asked to hear only about something that did not happen. For text: " + ReplyRule + " If work is stuck until they pick between options, " + askInCard + "use " + SilentTag + "." + offerReplies + " They don't change the tag."

// PRWatchNote follows a fired PR watch in a wake: whether the user hears about it.
const PRWatchNote = "The user does not see this. Tell them only if what they should do next has changed since your last message about this PR; otherwise end this wake silently."

// UserTurnNote ends what a wake adds to the user's own turn.
const UserTurnNote = "This is background for you, not for your reply: answer what the user wrote, and mention any of it only if they have to act on it."

// SubagentNote keeps the orchestrator quiet about partial results and has it give finished ones as answers.
const SubagentNote = "The user doesn't see this message or your subagents. If other parts of this work are still running, end this wake silently. Otherwise tell them the answer, without saying how it was found."

// UserStartedLead heads the reports of tasks the user started themselves or asked a worker for: context for the orchestrator only.
const UserStartedLead = "Context only: tasks the user started themselves or asked a worker for directly. The user already knows about these; do not tell them about these tasks or reply about them unless they ask."

// UserSteerNote goes with a message the user sent while the orchestrator was doing background work.
const UserSteerNote = "The user sent this while you were doing background work they cannot see. Answer them first, now, before any other command that is not needed for the answer: write it as plain text, which they see in the chat, without a tag such as " + DigestMarker + ". The chat already shows them you are working, so write nothing until you have the answer. Then finish the background work, and do not repeat the answer when you end it."

// ReactionIDPrefix opens the ID of the excerpt a message carries when it is the user's emoji reaction to a chat message.
const ReactionIDPrefix = "bot-reaction:"

// ReactionNote goes with the user's emoji reaction. Cloud's apps send the same text from packages/shared/chat/reaction.ts.
const ReactionNote = "The emoji in this message is a reaction the user tapped on the quoted message, not something they typed. Do what it calls for, then write back only if they need to know or do something: it answered or decided something and they must know the outcome, something failed, its meaning is unclear and matters (such as a 👎 on a proposal), or the quoted message waits for their approval in words, which a reaction does not give, so tell them to type it. Otherwise, as for thanks, agreement or a joke, reply with only " + SilentTag + ": no emoji, no thanks, no reason. This covers only the reaction: anything they typed that is still unanswered gets its answer as usual, without a tag, and work already under way goes on and ends as it would have."

// MovedWorkNote goes with a message that may move the agent's running work to the background. The result arrives
// outside any wake, where nothing reads a tag, and the chat would hide a reply that has one.
const MovedWorkNote = "If a command or subagent of yours was running, it was moved to the background and goes on there. Do not start it again, wait for it or check on it: its result comes to you when it ends. Do whatever depends on it only then. Your reply to that result goes straight to the user's chat, whatever an earlier message said about tags: write what they should know as plain text without a tag, or only " + SilentTag + " if nothing in it needs them."

// RedeliveredNote ends a wake sent again because the user's message stopped it.
const RedeliveredNote = "This is being sent again: a message from the user stopped you while you were working on it, and that message has been answered. Check what you already did, do not repeat it, and finish the rest."

// ResumeNote ends a request of the user's sent again because a newer message of theirs stopped it.
const ResumeNote = "This is being sent again: a newer message from the user stopped you while you were working on it, and that message has been answered. Check what you already did and said, do not repeat it, and finish what is left, unless the newer message changed or cancelled it. The user sees what you write here. If nothing is left to tell them, reply only with " + DigestMarker + "."
