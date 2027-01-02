# ao slack

Send a message in Slack as this orchestrator's bot. Only an Orchestrator V2
orchestrator can, from its own session, once the user has added its Slack bot
in the orchestrator's settings.

## When to use it

Only when the user asked for this message to go to Slack.

| The user says | You do |
| --- | --- |
| "Tell #dev the release is out" | Send it to `#dev` |
| "Send me the summary in Slack" | Send it to `me` |
| "Send me the daily report in Slack" | Send each day's report, until they stop it |
| "Summarize the release" | Answer in the chat. Send nothing |

- One request covers one message, unless they set up something ongoing.
- Updates, questions and results you have for the user stay in the chat.
- A message the user wrote to the bot in Slack is answered by your normal
  reply, which is posted in the same thread. Don't send it as well.

## Syntax

```text
ao slack send --to <#channel|me> <text> [--json]
```

- `--to` is a channel the bot is in, by name or ID, or `me` for the user's own
  direct messages. Quote the name: `--to "#dev"`.
- The text is up to 11,500 characters. Mentions such as `@channel` notify
  nobody.

The user's chat shows "Sent to #dev in Slack" with the text for each message sent.

## When it fails

Nothing is sent unless the command says so. Tell the user what it answered, and
don't send to another place instead, unless the table says so.

| Answer | Meaning |
| --- | --- |
| `SLACK_NO_BOT` | The user has not added a Slack bot for this orchestrator. The orchestrator's owner can add it from this chat or its settings. Say you are not in Slack yet, and offer to send it once you are |
| `SLACK_UNAVAILABLE`, `SLACK_SEND_UNAVAILABLE` | AO Cloud has no Slack bots for them. Use another Slack connection the user gave you, if you have one |
| `SLACK_NOT_IN_CHANNEL` | They have to invite the bot to that channel in Slack |
| `SLACK_CHANNEL_NOT_ALLOWED` | The bot's settings leave that channel out |
| `SLACK_BOT_PAUSED` | The bot is paused in Slack. Its owner can turn it on again in its Slack settings or by writing `resume` to it there |
| `SLACK_NOT_ALLOWED` | Someone who asked may not use this bot |
| `SLACK_NOBODY_ASKED` | It is not known who asked for this work. Have the user ask for the message in this chat |
| `SLACK_OWN_ORCHESTRATOR_ONLY` | Another session ran it. Only the orchestrator can, from its own session |
| `SLACK_OWNER_DM_ONLY` | `me` is the bot owner's direct messages, and someone else asked |
| `SLACK_OTHER_WORKSPACE` | Orchestrator may not be used in the bot's Slack workspace any more |
| `SLACK_COMPUTER_NOT_LINKED` | This computer is not linked to their account. Its owner can link it in Settings, under Remote hosts |
| `SLACK_NOT_SENT` | It failed before reaching Slack. You may try again |
| `SLACK_UNCONFIRMED` | It may be there already. Ask the user to look before sending again |

## Examples

```bash
ao slack send --to "#dev" "The release is out."
ao slack send --to me "Your daily report: ..."
```
