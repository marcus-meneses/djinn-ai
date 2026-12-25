# `@djinn-ai/skills`

Standalone dev-time CLI that compiles any Djinn `Toolbox` (`CodeTool`, `DispatcherTool`, `Mcp`, `LocalTool`) into a progressive-disclosure **`SKILL.md`** + single-file Node 20+ **`.mjs` CLI** (with optional `--compile` via Bun).

```bash
npx @djinn-ai/skills ./src/toolbox.ts --out ./.agents/skills/my-skill
```

> **Security Note:** Compiled skills are intended for **trusted local and coding agents** (Claude Code, Cursor, Codex, Antigravity). Never expose compiled skill CLIs directly to untrusted public end-user prompts.
