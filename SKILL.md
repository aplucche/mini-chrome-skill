---
name: mini-chrome-skill
description: Control a Chrome browser via Chrome DevTools Protocol using the cdp.ts CLI. Use this for web browser related tasks.
---

# cdp.ts — Browser Control Skill

CLI at `cdp`. Each invocation is one command. Chrome holds all state (cookies, sessions, tabs). Commands compose via bash.
Run via bun - if cdp unavailable as bash command install bun and add alias to cdp.ts

## Key commands

`goto <url>` · `click <text>` · `nav <link#>` · `back` · `forward` · `text` · `html [selector]` · `links` · `snap [file]` · `eval <js>` · `type <sel|#n> <text>` · `form [selector]` · `wait <text|selector>` · `tabs` · `tab <n>` · `close [n]` · `tree <text> [depth]` · `a11y [selector]` · `help`

Add `--json` for structured output. Add `--launch` on first command to start Chrome.

## Agent workflow pattern

1. **Perceive** — `a11y` for a semantic page snapshot, or `text` / `links` for quick reads
2. **Discover** — `tree 'visible text'` to get DOM ancestry, CSS path, and a unique selector for an element
3. **Harvest** — use the discovered selector with `html` or `eval` to extract all similar items
4. **Act** — `click`, `nav`, `type`, `goto`
5. **Forms** — `form` to see all fields with labels/types/values, then `type #0 value` to fill by field index

## Non-obvious bits

- `click` matches against textContent, aria-label, title, placeholder, alt, and value — not just visible text. It picks the tightest match (shortest matching string). Handles icon-only buttons, SVG labels, etc.
- `form` dumps all forms as structured field lists with indices. Use those indices with `type #0 myemail@...` to fill fields without needing CSS selectors
- `links` and `nav` share the same index — `links` to see them, `nav 5` to follow link 5
- `tree` returns a `selector` field — the shortest unique CSS selector it can find. Use it in `html`, `eval`, `type`
- `a11y` uses Chrome's accessibility tree (roles, names, states) — compact and semantic, good for understanding page structure without HTML noise
- `eval` runs arbitrary JS in page context and returns the value — your escape hatch for anything the commands don't cover
- Logs append to `cdp.jsonl` — one line per command with browser session ID, tab ID, command, args, result. An agent can replay the workflow from logs alone
- Browser ID in logs persists across invocations for the same Chrome process — use it to verify session/login continuity
