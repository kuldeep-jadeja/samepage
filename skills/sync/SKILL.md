---
name: sync
description: Sync Claude Code memory, handoffs, settings and skills with the user's other machines right now, instead of waiting for the session to end. Use when the user runs /samepage:sync, says "sync now", "push my memory", or is about to switch machines.
---

# Sync now

Run `node "${CLAUDE_PLUGIN_ROOT}/bin/samepage.mjs" now` from the current project. If the variable isn't filled in, the script is `bin/samepage.mjs` two folders up from this skill's base directory.

Reply with the script's one-line result. Add more only in these cases:
- **"not set up":** suggest `/samepage:setup`.
- **"Saved locally, not pushed":** it's offline or the remote refused. Show the reason; the next session start retries.
- **It kept the primary's copy of some files:** list them, and say the other machine's version is still in the repo's git history.
