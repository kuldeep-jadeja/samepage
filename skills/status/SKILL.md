---
name: status
description: Show whether samepage is working on this machine - its role (primary or secondary), the last sync, whether it is ahead or behind the other machines, and recent errors. Use when the user runs /samepage:status, or memory, settings or handoffs look out of date compared with another machine.
---

# samepage status

Run `node "${CLAUDE_PLUGIN_ROOT}/bin/samepage.mjs" status`. If the variable isn't filled in, the script is `bin/samepage.mjs` two folders up from this skill's base directory.

Summarise it in 2-4 lines: role, last sync, and whether anything is waiting to go up or come down. Then act on what the log shows:
- **`push failed` or `fetch failed`:** usually auth or network. Check `git -C ~/samepage remote -v` and `git -C ~/samepage push`, then say what you found.
- **`cannot parse`:** a settings file has invalid JSON. Name the file. samepage leaves it alone until it's fixed.
- **`merge failed`:** show `git -C ~/samepage status`. Never reset or force-push without asking.
- **Behind and the last sync is old:** offer `/samepage:sync`.
- **Memory looks stale in one repo:** check that the repo's `.claude/settings.local.json` has `autoMemoryDirectory` pointing into `~/samepage/projects/`. If it doesn't, run `node "<script>" link` from that repo and restart Claude Code.
