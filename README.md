# dead-code-finder (Claude Code plugin)

Report unused and leftover code in JavaScript and TypeScript projects. Read-only, with a comparison against the last run.

`/dead-code-finder` is a Claude Code slash command. It scans the project you are in and writes a report of code that looks unused. **It never changes your code**: you decide what to remove, in your own branch and pull request.

It works in any JavaScript or TypeScript project (Next.js, React, Express, NestJS, TypeORM and others), including repositories with several apps side by side, on Windows, macOS and Linux.

## What it reports

| Group | What it means |
|---|---|
| **Unused files** | Nothing imports the file, and nothing loads it by pattern or by path. The safest to look at removing. Files whose import was commented out are marked, because that usually means someone switched them off. |
| **Unused exports and types** | The file is used, but these exports are not imported anywhere. |
| **Check by hand** | Nothing imports it, but something may load it in a way the scan cannot follow: ORM entities loaded by a pattern, migrations, seeds, workers started by file path, scheduled jobs, config files. Each item says why. |
| **Leftovers** | Commented-out code blocks (10+ lines by default), and files still in use but named like old copies (`_old`, `backup`, `copy`, `_new`). |
| **Reviewed by Claude** | Claude checks the cases a scan can't judge on its own: sample or demo data in live code, TODOs asking for something to be removed, and pages nothing links to. |
| **Unused packages** | Listed in `package.json` but not imported. Node built-ins installed from npm (like `fs`) are pointed out. |
| **Other findings** | Packages used but missing from `package.json`, imports that cannot be resolved. |
| **Kept on purpose** | Code marked with `keep-unused` (see below), listed so nothing parked is forgotten. |

Every run is compared with the previous one: items are marked **NEW**, and a "Cleaned up since last run" list shows what was removed.

## Install

From a terminal (works everywhere, including for VS Code users):

```
claude plugin marketplace add PraveenMalakar1/dead-code-finder
claude plugin install dead-code-finder@dead-code-finder
```

Or inside Claude Code in the terminal:

```
/plugin marketplace add PraveenMalakar1/dead-code-finder
/plugin install dead-code-finder@dead-code-finder
```

In the VS Code extension, `/plugin` with arguments does not run: send `/plugin` on its own and add the marketplace `PraveenMalakar1/dead-code-finder` from the menu, or use the terminal commands above.

After installing, reload VS Code (**Developer: Reload Window**) or start a new Claude Code session so `/dead-code-finder` appears.

To update to the latest version later:

```
claude plugin marketplace update dead-code-finder
claude plugin update dead-code-finder@dead-code-finder
```

To try a local checkout:

```
/plugin marketplace add D:/path/to/dead-code-finder
/plugin install dead-code-finder@dead-code-finder
```

Needs Node 18 or later. [knip](https://knip.dev) is downloaded through `npx` on first use; nothing is installed into your project.

## Run

Open Claude Code in the project and run:

```
/dead-code-finder
```

Good times to run it: before opening a pull request, before a release, after finishing an A/B test or removing a feature.

The report is saved inside your git folder, so it is never committed and each developer keeps their own history:

```
.git/dead-code-finder/latest.md        the latest report
.git/dead-code-finder/reports/         the last 10 reports
.git/dead-code-finder/latest.json      full results
.git/dead-code-finder/last.json        what the next run compares with
```

## Keeping code on purpose

Put this on the line above an export or a commented-out block, or near the top of a file:

```ts
// keep-unused: needed again when the spring campaign returns
```

The item moves to **Kept on purpose**, with the reason.

## Project settings (optional)

A `.dead-code-finder.json` in the project root (commit it, so the whole team gets the same results):

```json
{
  "apps": ["client", "server"],
  "ignore": ["**/generated/**"],
  "checkByHand": [{ "pattern": "server/routes/webhooks/**", "reason": "called by the payment provider" }],
  "ignorePackages": ["some-cli-only-package"],
  "commentedBlockMinLines": 10
}
```

| Key | Use |
|---|---|
| `apps` | Folders to scan, when the automatic detection (every folder with a `package.json`) is not right. |
| `ignore` | Paths never to report. |
| `checkByHand` | Paths that are used from outside the code (other systems, webhooks, cron), with the reason shown in the report. |
| `ignorePackages` | Packages that are used but look unused (for example tools run by hand). |
| `commentedBlockMinLines` | Smallest commented-out block to report (default 10). |

If the project has its own knip config (`knip.json` and so on), knip uses it.

## Safety

- Read-only: it never edits, deletes, commits or installs anything in your project.
- It sends nothing anywhere. The only network use is `npx` downloading knip.
- If an app has no `node_modules`, its package results are skipped instead of being wrong, and the report says so.

## License

MIT
