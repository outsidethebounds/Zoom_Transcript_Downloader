# December release candidates

Each ZIP is cumulative. Use 2026.12.2 for acceptance; do not install multiple copies together.
Extract it, open chrome://extensions or edge://extensions, enable Developer mode, and load the extracted folder unpacked in a test profile. After replacing an unpacked build, reload the extension itself and refresh existing Zoom tabs.

## 2026.12
Recording timeouts now interrupt planning or saving instead of indicating a normal last page. Reviewed counts are checked against the plan. New My Notes rate-limit checkpoints store opaque inventory IDs and completed IDs locally, allowing reorder while refusing replaced items. Legacy checkpoints lack the full ID list; only position and count can be checked. Resume refreshes after a known cooldown. Unknown cooldowns still require confirmation.

## 2026.12.1
Source progress with estimates after three new outcomes and a short observation period. Progress overlay focuses Stop and makes background controls inert. Open Downloads opens the browser download root. Retry targets identifiable failed items still present in the reviewed inventory, not all pending items. Resume takes precedence for rate limits. Existing filenames are preserved by browser uniquification.

## 2026.12.2
Choose sources, scan, then narrow the list by title and inclusive calendar dates. Checked matching items in enabled sources are exported. Clearing filters expands the selection again. Items without a date are excluded when date filters apply. History is off by default. When enabled, the last 20 guided runs retain timestamps and outcome counts locally; disabling clears those summaries. Checkpoints are separate and required for recovery.

## Validation
Run each tests/*.test.mjs using Node. For offline browser coverage with Playwright and Chromium installed run node tests/browser.cjs from the extension root. It opens an isolated profile, substitutes synthetic Zoom tab responses and exercises the actual workspace. It does not perform real exports.
Before distribution, check real Chrome and Edge sign-in, multi-page exports crossing a page boundary, a selected subset from each source, duplicate handling, Stop, retry, output files and folder names. Verify resume on a naturally occurring cooldown, without intentionally triggering rate limits. Confirm completed file counts match disk. No store submission is part of these builds.
