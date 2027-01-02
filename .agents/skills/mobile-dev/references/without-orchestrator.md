# Without Orchestrator's `ao` command

The flow and the stop are the same. Only the device steps change: the scripts don't call `ao`, and the lab builds its own daemon from this checkout.

| Step | With `ao device` | Without it |
| --- | --- | --- |
| Get a device | `ao device open` | The person starts a simulator or emulator. Use its id from `xcrun simctl list devices booted` or `adb devices` |
| Install | `ao device install <app>` | `xcrun simctl install <id> <app>`, or `adb -s <id> install -r <apk>` |
| Open the pairing screen | `lab.sh connect` | The person taps Connect on the app's first screen. From a later screen: `xcrun simctl openurl <id> aomobile://connect` (they tap Open when iOS asks), or `adb -s <id> shell am start -a android.intent.action.VIEW -d aomobile://connect` |
| Pair | `lab.sh connect` types the values | The person types a name such as "Studio Mac", then the host, port and password that `lab.sh pair` prints. Connect stays off until there is a name |
| Open a chat, tap, type | `lab.sh open`, the agent-device command | The person does it while you record, from a checklist you give them |
| Record | `record.sh` with the device id | The same |
| Show the captures | `ao media <file>` | Give the file paths |

`lab.sh connect` and `lab.sh open` need the agent-device command that `ao device open` prints. If the person has that tool installed themselves, pass its command and the steps work as written.

Demo chats use the person's signed-in Claude Code and the runtime inside an installed Orchestrator app. With another agent, set `AO_MOBILE_LAB_AGENT`, for example to `codex`. With no agent that can sign in, record screens that don't need a reply and say so under "Not tested".

A simulator or emulator the person started is theirs: leave it running when you finish.
