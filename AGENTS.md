# Antigravity & Codex Token-Optimization Rules (`AGENTS.md`)

> **Mandatory Instructions for AI Coding Agents (Antigravity / Codex):**
> Follow these rules on every turn to keep token consumption **65%–78% lower** while maintaining **100% code quality**.

## 1. Never Read Lockfiles or Build Output (Saves ~74,600 Tokens/Turn)
- **NEVER** view or read `package-lock.json` (~49,643 tokens), `bun.lock` (~24,977 tokens), `node_modules/`, `dist/`, or `kashti-music-studio/output/*.mp4`.

## 2. Slice-Read Monolithic Files — Never Full-Read `src/App.tsx` (Saves ~55,000 Tokens/Turn)
- [`src/App.tsx`](file:///home/antigravity/ankitvyas19-blip/MY-WORK-BOARD/src/App.tsx) is **216,975 bytes (~57,099 tokens)**.
- [`server.ts`](file:///home/antigravity/ankitvyas19-blip/MY-WORK-BOARD/server.ts) is **~38,000 bytes (~10,000 tokens)**.
- [`kashti-music-studio/kashti_auto_studio.py`](file:///home/antigravity/ankitvyas19-blip/MY-WORK-BOARD/kashti-music-studio/kashti_auto_studio.py) is **~41,600 bytes (~10,956 tokens)**.
- **Rule:** Always locate target symbols first with `grep -n` and call `view_file` with a tight `StartLine` / `EndLine` window (60–100 lines max). Never load the entire file into context.

## 3. Respect Live Pause & Eco Flags (`data/token-control.json`)
- Before triggering any Gemini API, Veo 3.1 video generation, Lyria 3.5 music generation, or GitHub Actions workflow run, check [`data/token-control.json`](file:///home/antigravity/ankitvyas19-blip/MY-WORK-BOARD/data/token-control.json).
- If a project has `"paused": true`, do not execute background jobs or paid API calls for that project.
- If `"ecoMode": true`, default `kashti_auto_studio.py` to `--skip-veo` / local hybrid stitch mode during testing.

## 4. Keep Vultr Production Ports Untouched
- On Mumbai Vultr VM `65.20.71.124`, ports `:8081` (SCALPER Radar 2) and `:8082` (SCALPER Radar 1) must never be stopped, restarted, or modified when deploying `MY-WORK-BOARD` (`:8083`).
