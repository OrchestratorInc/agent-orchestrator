package orchestratorv2

// ReplyRule is how any result the user reads is written, whatever it came from. The standing prompt, every wake and a
// routine worker's instructions all quote it, so a new source needs no wording of its own.
const ReplyRule = "Start with what needs the user, if anything, such as a decision or a failure; don't say so when nothing does. " +
	"Then give what they asked for: the answer itself, or one line and a link for finished work. " +
	"Add only what would change what they do, such as a risk or a reviewer's comment. Stop there."
