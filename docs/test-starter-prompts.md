# Test Plan: Starter Prompts (#88)

**Branch:** `fix/88-starter-prompt-answers`
**Issue:** #88 — Starter prompts on new chat return wrong or empty answers

---

## Setup

1. Check out `fix/88-starter-prompt-answers`.
2. Run `npm run dev`.
3. Open http://localhost:3000 and log in.
4. Start a **new chat** for each section. Earlier messages in a chat can change how a follow-up is understood.

> The local `.env` points at the real database, so answers come from live Notion data.

---

## Section 1 — Starter prompts

Click the suggestions shown on a new chat.

- [ ] **TC-01:** What can you help me with?
  - **Expected:** Instant reply listing four areas (Tasks & status, People & ownership, Documents & policies, Recent activity), each with example questions.

- [ ] **TC-02:** Which tasks are currently in progress?
  - **Expected:** Heading "**N task(s) with status In Progress — 20 most recently edited**". Each task shows status, assignee and edited date.

- [ ] **TC-03:** What policies are documented in Notion?
  - **Expected:** Heading "**Policies documented in Notion (N)**" listing Laptop, Privacy, Recruitment, Reimbursement, Student Policies, and so on, followed by a "Related SOPs, handbooks & guidelines" section.

- [ ] **TC-04:** Summarize the latest project updates
  - **Expected:** Heading "**Latest updates in Notion — N page(s)…**", a list with edited dates and short excerpts.
  - **Note:** This returns a list, not a written summary. The fix that makes "summarize" questions produce a summary is on a separate branch, `fix/summarize-synthesis-match`.

---

## Section 2 — Reworded questions

Each one should give the same kind of answer as the matching starter prompt.

- [ ] **TC-05:** what can I ask you
  - **Expected:** Same help reply as TC-01.

- [ ] **TC-06:** what tasks are in development
  - **Expected:** In Progress list, as in TC-02.

- [ ] **TC-07:** show in-progress tasks
  - **Expected:** In Progress list, as in TC-02.

- [ ] **TC-08:** what's in progress?
  - **Expected:** In Progress list, as in TC-02.

- [ ] **TC-09:** list all completed tasks
  - **Expected:** List of tasks with status **Done**.

- [ ] **TC-10:** list all company policies
  - **Expected:** Policy list, as in TC-03.

- [ ] **TC-11:** what policies do we have
  - **Expected:** Policy list, as in TC-03.

- [ ] **TC-12:** what's new in notion
  - **Expected:** Latest updates list, as in TC-04.

- [ ] **TC-13:** which pages were recently updated?
  - **Expected:** Latest updates list, as in TC-04.

---

## Section 3 — Questions that must not change

These should answer **the same as on `dev`**, not with the new lists. This is the most important section.

- [ ] **TC-14:** Which tasks are in progress for Tamanna?
  - **Expected:** Only Tamanna's tasks.

- [ ] **TC-15:** What are my tasks in progress?
  - **Expected:** Only your own tasks.

- [ ] **TC-16:** What is the laptop policy?
  - **Expected:** Details of that one policy, not the policy list.

- [ ] **TC-17:** What is our remote work policy?
  - **Expected:** Search answer about that policy, not the policy list.

- [ ] **TC-18:** Latest updates on Oscar
  - **Expected:** About Oscar only.

- [ ] **TC-19:** Summarize the Oscar project
  - **Expected:** Oscar summary.

- [ ] **TC-20:** Status of Zuvy
  - **Expected:** Zuvy's status.

- [ ] **TC-21:** What tasks is Mahendra assigned to?
  - **Expected:** Mahendra's tasks.

- [ ] **TC-22:** hi / thanks / who are you
  - **Expected:** Normal greeting replies.

---

## Section 4 — Check the data against Notion

- [ ] **TC-23:** Open 2–3 links from each list (TC-02, TC-03, TC-04) in Notion.
  - **Expected:** Status, assignee and edited date match Notion.
  - **Note:** Edited dates can show one day earlier than in Notion (for example 24 Nov instead of 25 Nov). The existing lists display dates the same way, so this isn't new.

---

## Section 5 — Compare with production

- [ ] **TC-24:** Ask TC-01 to TC-04 in the deployed app and compare with the local answers.
  - **Expected:** Production shows the old (wrong or empty) answers; local shows the new ones.

---

## Reporting a problem

For any test that fails, record:

- **Test ID:** for example TC-16
- **Question asked:**
- **Answer received:** paste the full answer
- **Expected:**
