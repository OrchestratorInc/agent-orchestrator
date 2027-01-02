package orchestratorv2

// ReplyRule is how any result the user reads is written, whatever it came from. The standing prompt, every wake and a
// routine worker's instructions all quote it, so a new source needs no wording of its own.
const ReplyRule = "Start with what needs the user, if anything, such as a decision or a failure; don't say so when nothing does. " +
	"Then give what they asked for: the answer itself, or one line and a link for finished work. " +
	"However short, always include a risk that could change their decision, such as unreviewed changes, a reviewer's concern, customer impact, or an action that is unsafe to repeat. Stop there."

// QuestionRule is how an agent asks the user something, whichever question tool it has. Every session prompt quotes it once.
const QuestionRule = "Ask the user only what they must decide; take sensible defaults for the rest and say so. " +
	"Each question is one short sentence, about 100 characters, that they understand without knowing the code. " +
	"Background is one or two short sentences, in ask_user's context field or, without one, right after the question. Each option is a few words. Ask one question, rarely two."

// SessionLinkRule is how an agent mentions a session in anything the user reads. project is the project ID in the link, or
// its placeholder. Every prompt quotes it; commands/session.md has the cases it leaves out.
func SessionLinkRule(project string) string {
	return "Never give the user a session's ID or number (\"app-85\", \"session 85\", \"-85\"). Wherever they read about a session, tables and lists included, write its bare link, `ao://sessions/" + project + "/{session-id}`: " +
		"it shows the session's icon and current title. Add no link text or backticks, and never attach \"'s\". " +
		"IDs stay in commands, tool calls, messages to agents and code the user asked for. `ao session ls --json` lists them; if you can't find one, write the session's title instead. " +
		"For a session on another machine or in Cloud, use the `link` that `ao session get <id> --host <machine> --json` prints; see `commands/session.md`."
}
