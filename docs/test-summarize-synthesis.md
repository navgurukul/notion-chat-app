# Test Plan: "Summarize" Questions

**Branch:** `fix/90-summarize-synthesis-match`  
**Issue:** #90

---

## Setup

1. Check out `fix/90-summarize-synthesis-match`.
2. Run `npm run dev`.
3. Open http://localhost:3000 and log in.
4. Start a **new chat** for each test. Earlier messages in a chat can change how a follow-up is understood.

> The local `.env` points at the real database, so answers come from live Notion data.

**What a "list" looks like:** a heading such as "## 20 result(s) — …" followed by bullet points with links, statuses and "What's Inside" blocks.
**What a "summary" looks like:** written sentences that group the items into themes, with no long raw list.

---

## Section 1 — Should now give a summary

On `dev` these return a raw list.

- [ ] **TC-01:** Summarize the latest project updates
  - **Expected:** Written summary of recent work, grouped by project or area.

- [ ] **TC-02:** summarize tasks assigned to Tamanna
  - **Expected:** Written summary of Tamanna's work and focus areas, grouped (for example In Progress / Completed / Not Started).

- [ ] **TC-03:** summarise tasks assigned to Mahendra
  - **Expected:** Same as TC-02, for Mahendra. Checks the British spelling "summarise".

- [ ] **TC-04:** give me a summary of what Tamanna is working on
  - **Expected:** Describes her role and main areas of contribution.

---

## Section 2 — Wording should not change the style of answer

Each pair should give the same kind of answer.

- [ ] **TC-05:** Summarize the Oscar project / Summary of Oscar
  - **Expected:** Both give a project overview (what it is, its current state). Neither talks about "a person's role".

- [ ] **TC-06:** Summarize Zuvy / give me an overview of Zuvy
  - **Expected:** Both give a Zuvy overview.

- [ ] **TC-07:** What is the status of Oscar? / Summarize the status of Oscar
  - **Expected:** Both focus on status: latest activity, blockers and dates.

---

## Section 3 — Non-person topics

Check that the answer does **not** describe the topic as if it were a person ("their role", "their responsibilities").

- [ ] **TC-08:** summarise the reimbursement policy
  - **Expected:** Key points of the policy (travel, food, accommodation limits).

- [ ] **TC-09:** summarize the laptop policy
  - **Expected:** About the policy, or a note that the page has little content. Nothing about a person's role.

- [ ] **TC-10:** summarize the Employee Onboarding Hub
  - **Expected:** What the onboarding hub covers.

---

## Section 4 — Questions that must not change

No "summarize" wording, so these should answer **exactly as on `dev`**.

- [ ] **TC-11:** What tasks is Mahendra assigned to?
  - **Expected:** Raw list of Mahendra's tasks (not a written summary).

- [ ] **TC-12:** Which tasks are currently in progress?
  - **Expected:** Raw list "N task(s) with status In Progress — 20 most recently edited".

- [ ] **TC-13:** What policies are documented in Notion?
  - **Expected:** Policy list.

- [ ] **TC-14:** Who is working on Zuvy?
  - **Expected:** List of people on Zuvy.

- [ ] **TC-15:** hi / thanks
  - **Expected:** Normal greeting replies.

---

## Section 5 — Check the summaries against the data

- [ ] **TC-16:** For TC-02, also ask "What tasks is Tamanna assigned to?" in another chat and compare.
  - **Expected:** Every task the summary mentions is in the list, and none are invented. Statuses match.

- [ ] **TC-17:** For TC-01, also ask "which pages were recently updated?" in another chat and compare.
  - **Expected:** The summary only mentions pages from that list.

---

## Section 6 — Compare with production

- [ ] **TC-18:** Ask TC-01, TC-02 and TC-05 in the deployed app and compare with the local answers.
  - **Expected:** Production returns raw lists for TC-01 and TC-02; local returns summaries. TC-05 should be similar in both.

---

## Reporting a problem

For any test that fails, record:

- **Test ID:** for example TC-08
- **Question asked:**
- **Answer received:** paste the full answer
- **Expected:**
