package orchestratorv2

// ReplyRule is how any result the user reads is written, whatever it came from. The standing prompt, every wake and a
// routine worker's instructions all quote it, so a new source needs no wording of its own.
const ReplyRule = "Start with what needs the user, if anything, such as a decision or a failure; don't say so when nothing does. " +
	"Then give what they asked for: the answer itself, or one line and a link for finished work. " +
	"However short, always include a risk that could change their decision, such as unreviewed changes, a reviewer's concern, customer impact, or an action that is unsafe to repeat. Stop there."
