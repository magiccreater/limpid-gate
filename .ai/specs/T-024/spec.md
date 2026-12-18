---
id: T-024
type: bug
title: Reject non-finite tax rates on a new demo revision
risk: normal
status: draft
---

## Why
Demo #6 exposed an invalid amount when billing receives NaN. Remove the unused credential lookup as well.

## Steps to reproduce
1. Run formatInvoiceTotal with a 100 cent item on demo 1f1d424.
2. Pass Number.NaN as the tax rate and inspect the formatted result.

## Environment
Local Vitest on the demo v3 TypeScript source.

## Actual
The function returns USD NaN. The unused config reads an environment variable when imported.

## Expected
Reject invalid rates and keep currency defaults without reading credentials.

## Evidence
Local execution on 1f1d424 returned USD NaN on 2026-12-18.

## Impact
Invalid invoice totals and avoidable exposure in the demo app.

## Acceptance criteria
- AC-241: Given non-finite numbers, when formatting then the function throws RangeError.
- AC-242: Given rates zero and one, when formatting then the function produces the correct totals.
- AC-243: Given the v4 config, when imported then the currency default remains and no credential lookup or export exists.

## Dependencies and access
Local demo sources, no live calls.

## Rollback
Keep v1–v3 immutable. Withdraw the new branch from use.

## Reviewers
Claude and Gemini.

## Verification
The NaN and config export regressions failed on 1f1d424. On 6d3646e all ten demo tests passed with ESLint and TypeScript. The scanner found no issues in the main-to-v4 diff. No Bedrock calls or demo PR were made.
