# Edge cases

Pick the rows the change can affect, and name the ones you skipped.

| Case | Check when the change touches | How |
| --- | --- | --- |
| Keyboard open, closing, reopening | Chat, forms, sheets, menus | Open a menu and go back: the keyboard should stay as it was |
| Light and dark | Anything drawn | `xcrun simctl ui <id> appearance dark`, `adb -s <id> shell cmd uimode night yes` |
| Machine slow or gone | Anything that loads or sends | `lab.sh pause`, wait 30 s and 90 s, then `lab.sh resume` |
| Empty, one, many | Lists | No chats, one, and enough to scroll |
| Long content | Text, chat, rows | A long title, a long reply, a code block |
| While the agent is replying | Chat | Send a prompt with a long answer, then scroll and type |
| Large text | Text, rows, buttons | `simctl ui <id> content_size accessibility-extra-large`, `adb -s <id> shell settings put system font_scale 1.5` |
| Reduce Motion | Animations | `xcrun simctl spawn <id> defaults write com.apple.Accessibility ReduceMotionEnabled -bool true`, or `adb -s <id> shell settings put global transition_animation_scale 0`; then relaunch the app |
| Screen readers | New controls | Every control has a label; the 44 pt touch target is kept |
| Leave and come back | Anything with state | Home, wait, reopen; also a cold start |
| Back | New screens and sheets | iOS edge swipe, Android back gesture |
| Small, large, foldable | Layout | A small phone, a tablet or iPhone Duo |
| Older desktop app | New daemon routes or fields | A missing route or field must not break the screen |

Put settings you changed back afterwards.
