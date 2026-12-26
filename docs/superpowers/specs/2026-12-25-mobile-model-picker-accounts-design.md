# Switch agent accounts from the phone's model picker

Approved 2026-12-25, from mockups. Phone only; no daemon change.

## Why

Switching the agent's account on the phone sits behind ⋯ › Account in a chat and the header avatar in New task. Someone close to a usage limit is usually already in the model picker, so the switch should be there too.

## What it does

- The account's avatar (its letter, ringed by usage) sits beside "Search models". It shows only when the agent has two or more accounts, listing a login once.
- Tapping it swaps the model list for the accounts, in the same space. Each row has the avatar, name and usage. A signed-out account shows but can't be picked. Tapping the avatar again, or an agent, goes back to models.
- Tapping an account closes the picker, as tapping a model does.
- **Chat, agent idle:** the switch starts at once. The conversation stays on screen, and the composer shimmers with "Switching to …" as its placeholder until it is done. A failed switch leaves the chat on its old account and says so.
- **Chat, agent working:** it asks "Switch after this turn", "Stop and switch now" or "Cancel". ⋯ › Account asks the same.
- **New task:** the pick only sets the account the task starts on.

## Sending during a switch

The daemon refuses new messages until the old agent has stopped, then queues them for the new account (#7992). The phone follows the desktop's rule: typing always works, and send opens once the old agent has stopped. An older daemon refuses that send, and the message stays in the composer.

## Approaches

1. **Avatar beside search (picked).** No extra height over the keyboard, and New task already uses the avatar.
2. A row under the models. The name is always visible, but the panel grows by 44pt.
3. Account chips under the agents. One tap fewer, but emails are too long for chips.

## Not in this version

- An account for another agent. In a chat, the agent-switch request has no account field, so the avatar hides while another agent is shown. New task hides it too until one of that agent's models is picked.
- Cloud chats. The phone has no Cloud account code yet.

## Left alone

⋯ › Account and New task's header avatar stay. No native change, so this can ship over the air.
