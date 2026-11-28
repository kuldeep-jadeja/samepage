---
name: setup
description: Set up samepage on this machine so Claude Code memory, handoffs, settings, skills and CLAUDE.md sync with the user's other machines through a private git repo. Use when the user runs /samepage:setup, asks to sync Claude between machines, or joins a new machine to an existing sync.
argument-hint: "[primary|secondary] [private-repo-url]"
---

# Set up samepage

The script is `bin/samepage.mjs` in this plugin: `${CLAUDE_PLUGIN_ROOT}/bin/samepage.mjs`. If that variable isn't filled in, it's two folders up from this skill's base directory. Below, `SYNC` means `node "<that path>"`.

## Steps

1. **Check what's there.**
   - Run `node --version` (needs 18 or later) and `git --version`.
   - Run `gh auth status` too. It's optional, but makes the repo step easy.
   - Run `SYNC status`. If it prints a machine and role, this machine is already set up: show that, and only continue if the user wants to change something.

2. **Ask the user two things** in one AskUserQuestion call, unless the arguments already answer them.
   - **Is this the first machine, or joining an existing sync?** If gh is logged in, look first with `gh repo view samepage-data --json visibility,url`. If that finds a repo, suggest "joining" and use its URL.
   - **Is this machine the primary?** The primary is the one they develop on most. When both machines changed the same thing, its version wins. Recommend primary for the main work machine and secondary for laptops.

3. **Get a private repo.**
   - **First machine with gh:** propose `gh repo create samepage-data --private --description "Private samepage data"`. Confirm with the user before you create it, and use the URL it prints.
   - **First machine without gh:** ask for the URL of an empty private repo they created (GitHub, GitLab, Bitbucket or any git server).
   - **Joining:** use the URL of the repo the first machine made.
   - **Never** use a public repo, and never pass `--allow-public` yourself. Memory notes hold project details and sometimes server names.

4. **Run setup** from the repo the user is working in:
   ```
   SYNC setup --primary|--secondary --remote <url> [--project <other-repo-dir>]...
   ```
   - Add `--project` for other repos the user names. Every other repo links itself the first time Claude starts in it.
   - The data goes to `~/samepage` unless the user wants another folder (`--store <dir>`).
   - Setup backs up `~/.claude/settings.json` and `~/.claude/CLAUDE.md` to `~/.claude/backups/samepage/` first.
   - If it reports an error, read it to the user. Fix only what it names.

5. **Tell the user, in at most 5 lines:**
   - what was linked (from the output);
   - that they should restart Claude Code once, so memory is read from the synced folder;
   - for each other machine: install the plugin, then run `/samepage:setup` and choose "joining";
   - that instructions for every machine go in `~/samepage/global/CLAUDE.md`.

## Good to know
- **Stays on each machine:** `hooks`, `statusLine`, `env`, `autoMode` and helper-script settings, because they hold OS paths or secrets. Credentials, history and transcripts are never synced.
- **Skills:** only real skill folders are synced. Symlinked skills that another tool installed stay as they are.
- **The log** is `~/samepage/.sync.log`.
