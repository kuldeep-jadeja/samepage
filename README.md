<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.png">
  <img alt="samepage. Every machine on the same page. Claude Code's memory, handoffs, settings and skills follow you from your office desk to your laptop, through a private repo you own." src="assets/banner-light.png">
</picture>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2F6FD6"></a>
  <img alt="Claude Code plugin" src="https://img.shields.io/badge/Claude%20Code-plugin-15171C">
  <img alt="Node 18 or later" src="https://img.shields.io/badge/node-%E2%89%A518-1F9D61">
  <img alt="Linux, macOS and Windows" src="https://img.shields.io/badge/linux%20%C2%B7%20macOS%20%C2%B7%20windows-supported-4A4E57">
</p>

Claude Code learns a lot while you work: how your tests run, which branch deploys where, how you like your pull requests. It saves those as memory. But **that memory stays on the machine where it was written.** Switch from the office desktop to your laptop and Claude has forgotten all of it. Your settings, skills and session handoffs are missing too.

**samepage** fixes that. It keeps Claude Code's memory, handoffs, settings, skills and global `CLAUDE.md` in sync between all your machines, through a private git repo that you own. It runs by itself in the background, so there's nothing to remember.

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/how-it-works-dark.png">
  <img alt="At the office desk (primary), Claude learns that tests need a local Mongo and saves a memory; when the session ends it is pushed to your private repo, samepage-data, which holds memory, handoffs, CLAUDE.md, skills and shared settings. On the laptop (secondary) the next morning, Claude Code pulls first and already knows. If both machines changed the same thing, the primary's version wins. Hooks, status line, env and secrets never leave the machine. Offline, it saves locally and pushes later." src="assets/how-it-works-light.png">
</picture>

## Install

Inside Claude Code, then restart it so the hooks load:

```
/plugin marketplace add kuldeep-jadeja/samepage
/plugin install samepage@samepage
```

Then run:

```
/samepage:setup
```

Claude asks two questions: is this your **first machine or one joining**, and is it your **main machine**? It then:

- creates a private `samepage-data` repo for you (or uses one you name);
- links your memory, handoffs, settings and skills;
- backs up what it changes;
- pushes.

**On every other machine**, run the same two install commands, then `/samepage:setup` and choose *joining*. That's it.

> **Needs:** Claude Code, Node 18+, git, and a private git repo. The [GitHub CLI](https://cli.github.com) (`gh`) is optional; with it, Claude creates the repo for you. GitLab, Bitbucket or your own git server work too.

## What syncs

| | What | How it gets there |
| :-- | :-- | :-- |
| 🧠 | **Project memory** | `autoMemoryDirectory` in each repo's git-ignored `.claude/settings.local.json` points at the synced folder |
| 📝 | **Handoffs** (`knowledge/handoffs/`, from the [handoff](https://github.com/kuldeep-jadeja/claude-handoff-plugin) plugin) | the folder becomes a link into the synced folder |
| ⚙️ | **Settings**: model, permissions, plugins, skill on/off choices | merged into `~/.claude/settings.json` |
| 🧩 | **Your skills** | each skill folder is linked into `~/.claude/skills/` |
| 📜 | **Global `CLAUDE.md`** | `~/.claude/CLAUDE.md` imports `~/samepage/global/CLAUDE.md` |

Projects are matched by their git remote (`acme/api`), not by folder path. The same repo can sit in `~/work/api` on Linux and `C:\code\api` on Windows.

**Never synced:** credentials, chat history and transcripts. **Kept per machine:** `hooks`, `statusLine`, `env`, `autoMode` and helper-script settings, because they hold OS-specific paths or secrets. Skills that another tool installed as symlinks are left where they are.

## Which machine wins

You pick one **primary** machine, usually the one you develop on most. Every other machine is a **secondary**.

- Changes to **different** things are combined: a memory written at the office and another written on the laptop both end up everywhere.
- If both machines changed **the same** file or setting, **the primary's version wins**. The other version stays in the data repo's git history, so nothing is lost for good.
- The first time the primary joins, settings from both machines are kept, and the primary only wins where they clash. Plugins you installed on just the laptop survive.

## When it syncs

| Moment | What happens |
| :-- | :-- |
| Claude Code starts or resumes | Pulls, links the repo you opened, applies shared settings |
| Every 15 minutes while you work | Pushes in the background |
| The session ends | Pushes in the background, so exiting stays instant |
| `/samepage:sync` | Syncs right now, e.g. just before you leave the office |

It never blocks or breaks a session. When you're offline, changes are committed locally and pushed next time.

## Commands

| Command | What it does |
| :-- | :-- |
| `/samepage:setup` | Set up this machine, as the first one or as one joining |
| `/samepage:sync` | Sync now |
| `/samepage:status` | Role, last sync, ahead/behind, and recent errors with a diagnosis |

## Privacy and safety

- **Your data, your repo.** Nothing goes anywhere except the private git repo you choose. There's no server and no telemetry.
- **Public repos are refused.** On GitHub, setup checks the repo's visibility and stops if it's public.
- **Backups first.** Before setup changes `settings.json`, `CLAUDE.md`, skills or handoffs, it copies them to `~/.claude/backups/samepage/`.
- **Broken files are left alone.** If a settings file doesn't parse (a stray comma, or a half-written save), samepage skips it rather than overwriting it.
- **Nothing leaks into your projects.** Linked folders and local settings are git-ignored through `.git/info/exclude`, so they never appear in your project's commits.

## FAQ

<details>
<summary><b>Can I use more than two machines?</b></summary>

Yes. One machine is primary and any number are secondaries. They all sync through the same data repo.
</details>

<details>
<summary><b>A memory shows up on one machine but not the other</b></summary>

Run `/samepage:status` on both machines. Two common causes:

- The repo was linked during this session. The synced memory folder is read from the **next** Claude Code session, so restart once. Anything written in the meantime is copied over automatically.
- The other machine hasn't pushed yet. Run `/samepage:sync` there.
</details>

<details>
<summary><b>How do I add instructions for every project on every machine?</b></summary>

Put them in `~/samepage/global/CLAUDE.md`. The `~/.claude/CLAUDE.md` on each machine only imports that file. Lines below the import stay on that one machine.
</details>

<details>
<summary><b>I deleted a skill and it came back</b></summary>

Delete it from `~/samepage/global/skills/` instead. The link in `~/.claude/skills/` is recreated from there.
</details>

<details>
<summary><b>How do I change which machine is primary?</b></summary>

Run `/samepage:setup` again on both machines: choose primary on one and secondary on the other.
</details>

<details>
<summary><b>Where is the log?</b></summary>

`~/samepage/.sync.log`. It isn't committed.
</details>

<details>
<summary><b>How do I uninstall it?</b></summary>

1. Run `/plugin uninstall samepage@samepage`.
2. In each linked repo, remove the `autoMemoryDirectory` line from `.claude/settings.local.json`.
3. Replace the `knowledge/handoffs` link with a copy of `~/samepage/projects/<owner>/<repo>/handoffs`.
4. Replace `~/.claude/CLAUDE.md` with the contents of `~/samepage/global/CLAUDE.md`.

Your data repo stays where it is.
</details>

<details>
<summary><b>How does it work under the hood?</b></summary>

- **Plain git, no service.** The data repo is an ordinary git repo at `~/samepage`, set by `--store`.
- **Conflicts.** Sync commits local changes, fetches, then merges with `-X ours` on the primary and `-X theirs` on a secondary. Leftover modify/delete conflicts resolve to the preferred side.
- **Index repair.** After every merge, each `MEMORY.md` index is rebuilt, so every memory file is listed exactly once.
- **Settings.** `settings.json` is split into a shared part (`global/settings.shared.json`) and machine-local keys.
- **Links.** Directory links are junctions on Windows, so they need no admin rights, and symlinks elsewhere.
- **Concurrency.** A lock with an owner token keeps two sessions from syncing at once.
</details>

## Development

```bash
bash tests/sandbox.sh          # two fake machines + a bare repo; 40 checks, touches nothing outside a temp dir
claude plugin validate .       # check the manifests
python3 tools/render_assets.py # re-render the README artwork from assets/src/
```

The sandbox covers conflicts in both directions, deletes, offline sessions, unparsable settings, a primary joining late, and upgrading from a standalone install.

## License

[MIT](LICENSE) © Kuldeep Jadeja
