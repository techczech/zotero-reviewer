# Zotero Reviewer

![Zotero Reviewer](docs/CleanShot%202026-01-12%20at%2006.52.34.png)

Proof of concept alpha made by Dominik Lukeš using Codex CLI.

Simple Electron app for reviewing a local Zotero library with Gemini and embeddings. It mirrors the full-context flow from `zoterolm`, and adds embedding-based retrieval when a PDF exceeds the configured context window.

## Features
- Browse all Zotero items, filter by collection or author, and see which have PDF attachments.
- Index Zotero PDFs into a local embedding store.
- Ask questions about a paper (full-context when possible, embedding excerpts otherwise).
- Summarize papers with the same fallback logic.
- Compare two papers with full-context or retrieved excerpts.
- Token-budget guardrail to keep total usage under a configurable limit.

## Setup
1. Install dependencies:
   ```bash
   npm install
   ```
2. Provide your Gemini API key either via environment or in the app settings:
   ```bash
   export GEMINI_API_KEY="your-key"
   ```
3. Start the app:
   ```bash
   npm run start
   ```

## Notes
- Default Zotero data directory: `~/Zotero` (override in Settings if you use a custom data directory).
- Attachments are resolved from Zotero's `storage/<attachment-key>/` folder when the attachment path starts with `storage:`.
- Models are pulled from the Gemini API and defaults are set in Settings.
- The app stores embeddings and settings in the Electron user data directory.

## Token budget
- The app tracks total usage using Gemini API metadata and blocks calls when the budget would be exceeded.
- Default budget: 1,000,000 tokens (adjust in Settings).
- Optional: enter USD cost per 1k tokens to track estimated spend.

## Troubleshooting
- If `zotero.sqlite` is not found, verify the Zotero data directory.
- If PDFs fail to load, confirm the attachment is stored (not linked) or update the `storage` path.
- The app detects Zotero schema differences (e.g., `fields` vs `itemDataFields`) automatically.
