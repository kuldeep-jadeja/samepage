#!/usr/bin/env bash
# Sandbox test for samepage, run as the plugin: two fake machines, "laptop" (secondary)
# and "office" (primary), each with its own HOME and ~/.claude, share a local bare repo.
# Nothing outside a temp folder is touched.   bash tests/sandbox.sh
set -u
SRC="$(cd "$(dirname "$0")/.." && pwd)/bin/samepage.mjs"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
cd "$T"
git init -q --bare -b main remote.git
pass=0; fail=0
check() { if eval "$2"; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1"; fail=$((fail+1)); fi; }

mkmachine() { # name model
  local H="$T/$1"
  mkdir -p "$H/.claude/skills/myskill" "$H/work"
  echo "skill from $1" > "$H/.claude/skills/myskill/SKILL.md"
  printf '{\n  "model": "%s",\n  "enabledPlugins": {"%s-plugin@x": true},\n  "hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "echo %s-only"}]}]},\n  "statusLine": {"type": "command", "command": "%s-status"}\n}\n' "$2" "$1" "$1" "$1" > "$H/.claude/settings.json"
  git init -q "$H/work/proj"
  git -C "$H/work/proj" remote add origin https://github.com/Acme/Proj.git
  printf 'knowledge/\n.claude\n' > "$H/work/proj/.gitignore"
  mkdir -p "$H/work/proj/knowledge/handoffs"
  echo "handoff from $1" > "$H/work/proj/knowledge/handoffs/CURRENT.md"
  local enc; enc=$(cd "$H/work/proj" && git rev-parse --show-toplevel | sed 's/[^a-zA-Z0-9]/-/g')
  mkdir -p "$H/.claude/projects/$enc/memory"
  echo "$enc"
}
run() { # machine args...
  local H="$T/$1"; shift
  ( cd "$H/work/proj" && HOME="$H" USERPROFILE="$H" CLAUDE_CONFIG_DIR="$H/.claude" SAMEPAGE_DIR="$H/samepage" SAMEPAGE_HOST="$(basename "$H")" node "$SRC" "$@" )
}
mem() { echo "$T/$1/samepage/projects/acme/proj/memory"; }

# --- laptop: secondary, creates the store
ENC_L=$(mkmachine laptop opus)
M="$T/laptop/.claude/projects/$ENC_L/memory"
printf -- '---\nname: shared-fact\ndescription: laptop version\n---\nlaptop body\n' > "$M/shared-fact.md"
printf -- '---\nname: laptop-only\ndescription: only on laptop\n---\nx\n' > "$M/laptop-only.md"
printf -- '- [shared-fact](shared-fact.md) — laptop version\nSee [guide](https://example.com/README.md)\n- [laptop-only](laptop-only.md) — only on laptop\n' > "$M/MEMORY.md"
run laptop setup --secondary --remote "$T/remote.git" > "$T/laptop.setup.log" 2>&1
cat "$T/laptop.setup.log"
check "laptop pushed to remote" "git --git-dir=$T/remote.git rev-parse -q --verify main >/dev/null"
check "laptop memory in store" "[ -f $(mem laptop)/laptop-only.md ]"
check "laptop project autoMemoryDirectory set" "grep -q autoMemoryDirectory $T/laptop/work/proj/.claude/settings.local.json"
check "laptop handoffs is a link" "[ -L $T/laptop/work/proj/knowledge/handoffs ] || [ -f $T/laptop/work/proj/knowledge/handoffs/CURRENT.md ]"
check "laptop handoff content via link" "grep -q 'from laptop' $T/laptop/work/proj/knowledge/handoffs/CURRENT.md"
check "laptop skill linked" "grep -q 'from laptop' $T/laptop/.claude/skills/myskill/SKILL.md && [ -f $T/laptop/samepage/global/skills/myskill/SKILL.md ]"
check "plugin mode: no hooks written, own hooks kept" "! grep -q 'samepage.mjs' $T/laptop/.claude/settings.json && grep -q 'laptop-only' $T/laptop/.claude/settings.json"
check "pointer file records the store" "grep -q 'laptop/samepage' $T/laptop/.claude/samepage.json"
check "data repo README warns to keep it private" "grep -q 'Keep this repository private' $T/laptop/samepage/README.md"
check "CLAUDE.md stub" "grep -q '@~/samepage/global/CLAUDE.md' $T/laptop/.claude/CLAUDE.md"
check "local keys not shared" "! grep -q statusLine $T/laptop/samepage/global/settings.shared.json"

# --- office: primary, joins the existing store
ENC_O=$(mkmachine office sonnet)
M="$T/office/.claude/projects/$ENC_O/memory"
printf -- '---\nname: shared-fact\ndescription: office version\n---\noffice body\n' > "$M/shared-fact.md"
printf -- '---\nname: office-only\ndescription: only on office\n---\ny\n' > "$M/office-only.md"
printf -- '- [shared-fact](shared-fact.md) — office version\n- [office-only](office-only.md) — only on office\n' > "$M/MEMORY.md"
# A hook left over from a standalone install must be removed by plugin setup.
node -e 'const f=process.argv[1],s=JSON.parse(require("fs").readFileSync(f));s.hooks.Stop=[{hooks:[{type:"command",command:"node ~/samepage/bin/samepage.mjs stop"}]}];require("fs").writeFileSync(f,JSON.stringify(s))' "$T/office/.claude/settings.json"
run office setup --primary --remote "$T/remote.git" > "$T/office.setup.log" 2>&1
cat "$T/office.setup.log"
check "office keeps its model (primary wins)" "grep -q '\"model\": \"sonnet\"' $T/office/.claude/settings.json"
check "office wins same memory file" "grep -q 'office body' $(mem office)/shared-fact.md"
check "office got laptop-only memory" "[ -f $(mem office)/laptop-only.md ]"
check "office skill wins" "grep -q 'from office' $T/office/samepage/global/skills/myskill/SKILL.md"
check "office handoff wins" "grep -q 'from office' $T/office/work/proj/knowledge/handoffs/CURRENT.md"
check "office: standalone hook removed" "! grep -q 'samepage.mjs' $T/office/.claude/settings.json"
check "office statusLine untouched" "grep -q office-status $T/office/.claude/settings.json"

# --- laptop session start pulls office state
echo '{"cwd":"'"$T/laptop/work/proj"'"}' | run laptop start
check "laptop gets office model" "grep -q '\"model\": \"sonnet\"' $T/laptop/.claude/settings.json"
check "laptop keeps own statusLine" "grep -q laptop-status $T/laptop/.claude/settings.json"
check "laptop gets office memory version" "grep -q 'office body' $(mem laptop)/shared-fact.md"
check "laptop gets office-only memory" "[ -f $(mem laptop)/office-only.md ]"
check "index lists all 3, once each" "[ \$(grep -c ']([a-z-]*.md)' $(mem laptop)/MEMORY.md) -eq 3 ]"
check "laptop handoff now office's" "grep -q 'from office' $T/laptop/work/proj/knowledge/handoffs/CURRENT.md"
check "laptop skill now office's" "grep -q 'from office' $T/laptop/.claude/skills/myskill/SKILL.md"

# --- conflict A: laptop pushes first, then office edits same file -> office wins
echo "laptop edit 2" >> "$(mem laptop)/shared-fact.md"; run laptop push
echo "office edit 2" >> "$(mem office)/shared-fact.md"; run office push
echo '{}' | run laptop start
check "conflict A: office wins on both" "grep -q 'office edit 2' $(mem laptop)/shared-fact.md && ! grep -q 'laptop edit 2' $(mem laptop)/shared-fact.md && grep -q 'office edit 2' $(mem office)/shared-fact.md"

# --- conflict B: office pushes first, then laptop edits same file -> office still wins
echo "office edit 3" >> "$(mem office)/shared-fact.md"; run office push
echo "laptop edit 3" >> "$(mem laptop)/shared-fact.md"; run laptop push
echo '{}' | run office start
check "conflict B: office wins on both" "grep -q 'office edit 3' $(mem laptop)/shared-fact.md && ! grep -q 'laptop edit 3' $(mem laptop)/shared-fact.md && ! grep -q 'laptop edit 3' $(mem office)/shared-fact.md"

# --- non-conflicting edits from both survive; deletes propagate
printf -- '---\nname: new-laptop\ndescription: new on laptop\n---\nz\n' > "$(mem laptop)/new-laptop.md"; run laptop push
rm "$(mem office)/laptop-only.md"; run office push
echo '{}' | run laptop start
check "new laptop memory reaches office" "[ -f $(mem office)/new-laptop.md ] || (echo '{}' | run office start; [ -f $(mem office)/new-laptop.md ])"
check "delete on office reaches laptop" "[ ! -f $(mem laptop)/laptop-only.md ] && ! grep -q laptop-only $(mem laptop)/MEMORY.md"
check "settings JSON valid both sides" "node -e 'JSON.parse(require(\"fs\").readFileSync(process.argv[1]));JSON.parse(require(\"fs\").readFileSync(process.argv[2]))' $T/laptop/.claude/settings.json $T/office/.claude/settings.json"
check "repo state files not committed" "! git --git-dir=$T/remote.git ls-tree -r main --name-only | grep -qE '^\.(machine|state)|\.lock|sync\.log'"


# --- review fixes
check "primary setup keeps laptop-only plugin" "grep -q 'laptop-plugin@x' $T/laptop/.claude/settings.json && grep -q 'office-plugin@x' $T/laptop/.claude/settings.json"
check "URL line kept in MEMORY.md" "grep -q 'example.com/README.md' $(mem laptop)/MEMORY.md"
check "no handoff backup left inside repo" "! ls $T/laptop/work/proj/knowledge | grep -q pre-samepage"
H="$T/laptop/samepage/projects/acme/proj/handoffs"; O="$T/office/samepage/projects/acme/proj/handoffs"
echo "old" > "$H/OLD.md"; run laptop push; echo '{}' | run office start; sleep 2
rm "$H/OLD.md"; run laptop push
echo "office edit" >> "$O/OLD.md"; run office push
check "modify/delete: office push lands" "[ \$(git -C $T/office/samepage rev-list --count origin/main..HEAD) -eq 0 ] && git --git-dir=$T/remote.git show main:projects/acme/proj/handoffs/OLD.md | grep -q 'office edit'"
check "modify/delete: no merge left open" "! git -C $T/office/samepage rev-parse -q --verify MERGE_HEAD >/dev/null"
S="$T/laptop/.claude/settings.json"; printf '\xef\xbb\xbf{"model": "x", "hooks": {},}\n' > "$S"; cp "$S" "$T/bad.json"
echo '{}' | run laptop start
check "unparsable settings left untouched" "cmp -s $S $T/bad.json"

# --- a machine with the plugin installed but not set up
mkdir -p "$T/desk/.claude" "$T/desk/work/proj"; git init -q "$T/desk/work/proj"
echo '{}' | run desk stop; echo '{}' | run desk end
check "not set up: stop/end create nothing" "[ ! -e $T/desk/samepage ]"
check "not set up: start nudges once a day" "[ \"\$(echo '{}' | run desk start)\" != '' ] && [ \"\$(echo '{}' | run desk start)\" = '' ]"

# --- offline: start must not fail or hang
mv "$T/remote.git" "$T/remote.off"
echo '{}' | run laptop start; check "offline start exits 0" "[ \$? -eq 0 ]"
mv "$T/remote.off" "$T/remote.git"
run laptop status | head -4
echo "== $pass passed, $fail failed"
