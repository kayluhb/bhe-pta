# Paper check fields Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend Add paper so treasurer can enter email, date paid, and check number, and the row is created as Written in All reimbursements.

**Architecture:** Extend `adminPaperSubmissionSchema` and the paper create API INSERT; add matching fields on `admin.reimbursement-paper.tsx`. Reuse treasurer-field validation patterns already used for check_number / date_paid.

**Tech Stack:** React Router admin route, Zod, D1 `submissions` (+ existing `check_number`, `date_paid`, `check_amount` columns).

**Spec:** `docs/superpowers/specs/2026-12-14-paper-check-fields-design.md`

## Global Constraints

- Status on create must be `check_written` (not pending, not check_delivered).
- Do not send check-delivered (or other) email on create.
- Email is required and must pass Zod `.email()`.
- Alphabetize JSX props where the file already does.

## Review Focus

- Blank check number → store null (same as treasurer fields), still Written.
- Invalid email → 400 validation, no DB row.
- date_paid missing or bad format → 400.
- Multi-line amounts → check_amount equals sum.
- Placeholder `PAPER_ENTRY_REQUESTER_EMAIL` removed from create path.

---

### Task 1: Schema + validation tests

**Files:**
- Modify: `app/lib/reimbursement/validation.ts` (`adminPaperSubmissionSchema`)
- Modify: `app/lib/__tests__/validation.test.ts`

**Interfaces:**
- Produces: `adminPaperSubmissionSchema` accepts `{ lines, payableTo, primaryBudgetAccount, email, datePaid, checkNumber? }` where `email` is required email, `datePaid` is `YYYY-MM-DD`, `checkNumber` optional (empty → null via same preprocess as `adminTreasurerFieldsSchema.check_number`).

- [ ] **Step 1: Write failing tests** for happy parse (email, datePaid, trimmed checkNumber) and rejects (bad email, bad datePaid).

- [ ] **Step 2: Run** `pnpm exec vitest run app/lib/__tests__/validation.test.ts` — expect FAIL on missing fields.

- [ ] **Step 3: Extend** `adminPaperSubmissionSchema` with `email`, `datePaid` (`isoDayString`), optional `checkNumber` (reuse treasurer preprocess / null).

- [ ] **Step 4: Re-run vitest** — expect PASS.

- [ ] **Step 5: Commit** `test: paper submission schema accepts email and check fields`

---

### Task 2: Paper create API

**Files:**
- Modify: `app/routes/api.admin.reimbursement-paper-create.ts`

**Interfaces:**
- Consumes: extended `adminPaperSubmissionSchema`.
- Produces: INSERT sets `requester_email` from body, `status = 'check_written'`, `check_amount`, `check_number`, `date_paid`; PDF requester email uses body email; remove `PAPER_ENTRY_REQUESTER_EMAIL`.

- [ ] **Step 1: Update INSERT** columns/values for email, `check_written`, treasurer fields; bind `check_amount` = totalAmount.

- [ ] **Step 2: Smoke-check** types / logic by reading the action; no automated API test exists — rely on validation tests + manual form save.

- [ ] **Step 3: Commit** `feat: create paper reimbursements as written with check fields`

---

### Task 3: Add paper form UI

**Files:**
- Modify: `app/routes/admin.reimbursement-paper.tsx`

**Interfaces:**
- Consumes: POST body shape from Task 1.
- Produces: form fields Email, Date paid, Check number; copy updated; defaults date paid to today (`YYYY-MM-DD`).

- [ ] **Step 1: Add** controlled inputs for email, datePaid (type=date), checkNumber; include in JSON body; update helper copy.

- [ ] **Step 2: Client-required** email + datePaid before submit (in addition to server Zod).

- [ ] **Step 3: Commit** `feat: add email and check fields to paper reimbursement form`
