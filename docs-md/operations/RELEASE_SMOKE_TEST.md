# Release smoke test

A script that checks one integrator's flow still works on the **test** environment before a production deploy. The flow is `POST /api/upload`, poll `GET /api/documents/:id`, then `GET /api/documents/:id/ocr`, with CFD's `ocr-only-minimal` workflow (version 2: prebuilt read model, no review step, files removed after processing).

It ends with a pass or fail result and a short report for the release approver to attach to the release pull request. Run it on test before every production deploy. CI wiring is tracked under the existing ticket.

- Script: [`scripts/release-smoke/release-smoke.mjs`](../../scripts/release-smoke/release-smoke.mjs)
- Exit code: `0` is a pass, `1` is a fail.
- It does not touch other groups' data, and it deletes what it creates (see [What it leaves behind](#what-it-leaves-behind)).

## Before the release: how to run it

### Option A: GitHub (the normal way)

1. Open **Actions > Release Smoke Test > Run workflow** and run it on the branch you are releasing.
2. Wait for it to finish (about two minutes). The job log shows a progress line for each check.
3. Open the run's **Summary** tab. The report is there, and also in the `release-smoke-report` artifact.
4. If it passed, attach or paste the report in the release pull request. If it failed, do not release; see [If it fails](#if-it-fails).

One-time setup in the GitHub `test` environment: variables `DIP_API_URL` and `DIP_GROUP_ID`, and secret `DIP_API_KEY` (see [Configuration](#configuration)).

### Option B: from your machine

1. Run `npm ci` once from the repository root.
2. Create `scripts/release-smoke/.env.smoke` (already git-ignored) with one `NAME=value` per line and no quotes:

   ```
   DIP_API_URL=https://<test backend host>
   DIP_GROUP_ID=<group id>
   DIP_API_KEY=<group API key>
   ```

3. From the repository root, run:

   ```sh
   node --env-file=scripts/release-smoke/.env.smoke scripts/release-smoke/release-smoke.mjs --report scripts/release-smoke/report.md
   ```

   Or from inside `scripts/release-smoke/`:

   ```sh
   node --env-file=.env.smoke release-smoke.mjs --report report.md
   ```

4. Watch the progress lines (they go to stderr). The report is printed at the end and written to `report.md` (also git-ignored). Attach it to the release pull request.

Without a file, set the variables inline: `DIP_API_URL=... DIP_GROUP_ID=... DIP_API_KEY=... node scripts/release-smoke/release-smoke.mjs`. The script does not read `.env` by itself, so use `--env-file` as above. Keep the file separate from your app's `.env` so a local setting can never point the smoke test at the wrong environment. Never commit the key or paste it into chat or the report; the script never prints it.

## Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `DIP_API_URL` | variable | Base URL of the test backend, for example `https://<host>` |
| `DIP_GROUP_ID` | variable | The default group on test. The temporary workflow copy and the test documents are created in it |
| `DIP_API_KEY` | secret | An API key for that group |

## What it checks

- **Setup:** a copy of the workflow from [`fixtures/ocr-only-minimal.json`](../../scripts/release-smoke/fixtures/ocr-only-minimal.json), under its own slug `release-smoke-<id>`, so CFD's workflow is never touched. The file is the `config` of CFD's `ocr-only-minimal` version 2. When CFD changes the workflow, replace it with the new `config`.
- **Inputs:** a one-page PDF, a five-page PDF, two JPGs (about 21 KB and 73 KB), a PNG and a sample form, each plain, with markdown (`ctx_overrides.outputFormat`), with layout (`model_id: prebuilt-layout`), and with both. The files are generated at run time. Each must finish `complete`, return the expected text and page count, and be in the right text or markdown format.
- **Password-protected PDF:** rejected with 422 `password_protected` and a reason.
- **Errors:** bad or missing API key (401); missing file, empty file, unknown field, bad `file_type`, corrupt PDF (400); unknown workflow (404); another group's `group_id` (403); unknown document (404).
- **Load:** 15 simultaneous uploads all finish.
- **Clean-up:** after processing, `/view` and `/download` return 410 and `/ocr` still returns the text.
- **Response shape:** [`contract.json`](../../scripts/release-smoke/contract.json) lists every field that must be present with its type, for each response. Add each field the integrator's service reads; a missing or retyped field then fails the run. `workflow_id` is not in it: it was removed from the API on 7 October (`f82865c4`), so listing it would fail the run.

## If it fails

The report names each failing check and why. Read it first, then:

- **Shape failure** (`missing field` or `wrong type`): a response changed. Either the change is a regression to fix, or the integrator must agree to it before release.
- **`conversion_failed` or other 4xx/5xx on an upload:** look in the backend log for the `requestId` of that upload.
- **Timeouts:** check that Temporal and the worker are running on test, and that Azure Document Intelligence is reachable.
- **A 429:** the script retries with back-off. Repeated 429s mean something else is using the test API at the same time; try again later.

A failed run still deletes what it created. Re-run after fixing; do not edit the script to make a check pass.

## What it leaves behind

It deletes every document it created and the workflow copy, even when checks fail, and the report says whether deletion worked. The API cannot remove audit events (`document_uploaded`, `document_accessed`, and so on) or Temporal execution records, so those remain until their retention windows expire. The run also counts against the test environment's rate limits (about 100 requests a minute per endpoint) and uses Azure Document Intelligence.
