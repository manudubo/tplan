# TPlan for Claude Code

@AGENTS.md

Everything about the repo (rules, map, commands, ports) is in `AGENTS.md`, imported above. Only what is specific to
Claude Code lives here:

- Skill: `.claude/skills/ui-review/SKILL.md` runs the UI review for any visual change.
- `.claude/settings.json` (tracked): commands allowed, asked and denied, and two hooks.
  - `.claude/hooks/guard-bash.mjs` (before Bash): blocks installing a package that is in no `package-lock.json`,
    piping a download into a shell, reading secret files and commands that reach a remote host (ssh, scp, rsync, tailscale, kcadm).
  - `.claude/hooks/typecheck-touched.mjs` (after Edit or Write): type-checks the workspace of a touched `.ts` file and
    reports errors back without blocking.
- The deny rules on `Read` are what keeps `.env`, `*.tfvars` and Terraform state out of reach. `.claudeignore` is not
  a Claude Code mechanism and protects nothing.
