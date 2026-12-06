/**
 * Rule-based question classifier (legacy regex patterns) & confidence scoring.
 *
 * Absorbed rule-confidence.ts so that regex parsing and score evaluation
 * live together in a single module.
 */
export type { ParsedQuery, QueryKind, QuerySource } from "@/lib/query/types";
import type { ParsedQuery, QueryKind } from "@/lib/query/types";

import {
  extractCrossDocSummaryTopic,
  extractYearFromQuestion,
  isCrossDocSummaryQuestion,
  looksLikeSinglePageTitle,
  normalizePersonNameForMatch,
  stripTemporalSuffixFromPerson,
  stripYearSuffixFromPerson,
  isNoiseTopic,
  stripDocWords,
  cleanExtractedTitle,
} from "@/lib/query/normalize";

export { isNoiseTopic, cleanExtractedTitle };

export { extractCrossDocSummaryTopic, extractYearFromQuestion, isCrossDocSummaryQuestion };

type RulesQuery = Omit<ParsedQuery, "confidence" | "source">;

function withYear(question: string, partial: Omit<RulesQuery, "raw" | "year">): RulesQuery {
  const year = extractYearFromQuestion(question);
  return { ...partial, year, raw: question };
}

// ─── Reusable keyword groups ────────────────────────────────────────────────
const PEOPLE_WORDS = ["developers", "developer", "devs", "dev", "engineers", "engineer", "people", "team members", "team member"];
const LIST_WORDS = ["list", "show", "display", "get", "give", "give me", "provide"];
const COUNT_WORDS = ["how many", "number of", "total", "count"];

function keywordsPattern(words: string[], flags = "i"): RegExp {
  const sorted = [...words].sort((a, b) => b.length - a.length);
  const joined = sorted.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(joined, flags);
}

const PEOPLE_PATTERN = keywordsPattern(PEOPLE_WORDS);
const LIST_PATTERN = keywordsPattern(LIST_WORDS);
const COUNT_PATTERN = keywordsPattern(COUNT_WORDS);

function preprocessQuestion(text: string) {
  return text
    .replace(/\bsummry\b/gi, "summary")
    .replace(/\bsummerrize\b/gi, "summarize")
    .replace(/\bsummarise\b/gi, "summarize")
    .replace(/\bbeed\b/gi, "been")
    .replace(/\bbeeng\b/gi, "being")
    .replace(/\bworkd\b/gi, "worked")
    .replace(/\bworkin\b/gi, "working")
    .replace(/\bprojct\b/gi, "project")
    .replace(/\bprojcts\b/gi, "projects")
    .replace(/\bprojt\b/gi, "project");
}

function normalize(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function cleanPageTitle(value: string) {
  return value
    .replace(/^[-–—:\s]+/, "")
    .replace(/[?!.,;]+$/g, "")
    .trim();
}

function cleanComparePageTitle(value: string) {
  return cleanPageTitle(value)
    .replace(
      /\s+(?:scope|status|overview|features?|roadmap|differences?|comparison)(?:\s+in\s+scope)?$/i,
      "",
    )
    .trim();
}

function cleanPersonName(value: string | null) {
  if (!value) return null;
  let val = value
    .trim()
    .replace(/^(?:can\s+you\s+)?(?:please\s+)?(?:tell\s+me\s+)?(?:what\s+about\s+)?(?:show|list|get|display|find|check)(?:\s+down)?\s+/i, "")
    .replace(/^(?:the\s+)?(?:project\s+name|person\s+name|user\s+name|assignee\s+name|name\s+of|name|person|user|developer|dev|member|team\s+member)\s+(?:of|for|is|named)?\s+/i, "")
    .replace(/\s+(on|in|for|at|during|since|before|after)$/i, "")
    .trim();
  if (/\b(project|projects|page|pages|doc|docs|document|documents)\b/i.test(val)) {
    return null;
  }
  let cleaned = stripYearSuffixFromPerson(
    stripTemporalSuffixFromPerson(
      stripDocWords(val)
    )
  ).trim();

  // Queries like "give task for me from 5 april 2026 to 14 october 2026"
  // should not be interpreted as a person name. Strip the trailing date-range
  // connector even when it is the last token or is followed by a month/day range.
  cleaned = cleaned
    .replace(/\s+(?:from|to|between)\s+(?:\d{1,2}(?:st|nd|rd|th)?\s+)?(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)(?:\s+\d{4})?.*$/i, "")
    .replace(/\s+(?:from|to|between)\s*$/i, "")
    .trim();

  cleaned = cleaned
    .replace(/\s+(?:has|have|had|is|are|was|were)\s+(?:currently\s+)?(?:been|beed|beeng|bin\s+)?(?:working|worked|done|doing|assigned|on).*/i, "")
    .replace(/\s+(?:has|have|had|is|are|was|were|been|beed|beeng|bin|currently|working|worked|done|doing|assigned|on)\b.*/i, "")
    .replace(/^(?:did|does|do|is|are|was|were|has|have|had)\s+/i, "")
    .trim();

  if (!cleaned) return null;
  if (/^(what|which|who|when|where|why|how|is|was|are|were|task|tasks|project|projects|work|manager|lead|only|one|there|here|any|some|someone|anyone|no\s+one|nobody|everyone|everybody)$/i.test(cleaned)) {
    return null;
  }
  return normalizePersonNameForMatch(cleaned);
}

function extractAfter(text: string, patterns: RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return stripDocWords(match[1].trim());
  }
  return null;
}

function extractPageTitle(text: string, patterns: RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const title = cleanPageTitle(match[1].trim());
      if (title.length >= 4) return title;
    }
  }
  return null;
}

function parseActivityQuery(question: string, q: string): RulesQuery | null {
  const teamActivityMatch =
    question.match(
      /\b(?:most|mostly|least|lowest|bottom)\s+active\s+(?:team\s+member|person|contributor|member)?\s*(?:in|on|for)\s+([^?.!]+?)(?:\?|$)/i,
    );
  if (teamActivityMatch?.[1]) {
    const docTitle = stripDocWords(teamActivityMatch[1]);
    return {
      kind: "team_activity",
      docTitle,
      raw: question,
      parserConfidence: 0.95,
    };
  }

  const teamRosterMatch =
    question.match(
      /\bwho(?:\s+all|\s+else)?\s+(?:is|are)\s+(?:all\s+)?(?:working|work(?:ing)?|associated|part|belonging)\s+(?:on|with|to)?\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i,
    ) ??
    question.match(
      /\b(?:who\s+all|which\s+people|list\s+(?:all\s+)?(?:people|members|team|team\s+members))\b[\s\S]*?\b(?:working|work(?:ing)?|associated|for|on|in|with)\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i,
    ) ??
    question.match(
      /\b(?:how\s+many|number\s+of)\s+(?:people|members|team\s+members|devs|developers|engineers)\s+(?:are\s+)?(?:working|work(?:ing)?|associated)\s+(?:on|with)?\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i,
    );
  if (teamRosterMatch?.[1]) {
    const docTitle = stripDocWords(teamRosterMatch[1]);
    const lowerDoc = docTitle.toLowerCase();
    const isSinglePage = /\b(mvp|app|page|list|prd|spec|sow|proposal|design|dashboard|task|issue|ticket|bug|screen|login|signup|ui|ux|frontend|backend|widget|widgets)\b/i.test(lowerDoc);
    if (!isSinglePage) {
      return {
        kind: "team_roster",
        docTitle,
        raw: question,
        parserConfidence: 0.90,
      };
    }
  }

  const projectWorkedInYearMatch =
    question.match(
      /\b(?:all\s+(?:the\s+)?)?projects?\s+(.+?)\s+(?:has|have)\s+worked(?:\s+on)?(?:\s+in\s+(20\d{2}))?/i,
    ) ??
    question.match(
      /\b(?:what|which)\s+projects?\s+(.+?)\s+(?:has|have)\s+worked(?:\s+on)?(?:\s+in\s+(20\d{2}))?/i,
    ) ??
    question.match(
      /\b(?:what|which)\s+projects?\s+(.+?)\s+worked(?:\s+on)?\s+in\s+(20\d{2})/i,
    ) ??
    question.match(
      /\b(?:what|which)\s+projects?\s+(?:did|does)\s+(.+?)\s+work\s+on\s+in\s+(20\d{2})/i,
    );
  if (projectWorkedInYearMatch?.[1]) {
    const person = cleanPersonName(projectWorkedInYearMatch[1]);
    if (person) {
      const yearFromGroup = projectWorkedInYearMatch[2];
      const year = yearFromGroup
        ? Number.parseInt(yearFromGroup, 10)
        : extractYearFromQuestion(question);
      return withYear(question, {
        kind: "activity_summary",
        personName: person,
        ...(year ? { year } : {}),
      });
    }
  }

  const tasksWorkedMatch =
    question.match(/\b(?:which|what)\s+tasks?\s+(.+?)\s+(?:has|have)\s+worked(?:\s+on)?/i) ??
    question.match(/\b(?:which|what)\s+tasks?\s+(?:did|has|have)\s+(.+?)\s+work(?:\s+on)?/i) ??
    question.match(/\b(?:which|what)\s+tasks?\s+(.+?)\s+worked(?:\s+on)?/i);
  if (tasksWorkedMatch?.[1]) {
    const person = cleanPersonName(tasksWorkedMatch[1]);
    if (person) {
      return withYear(question, { kind: "worked_on_list", personName: person });
    }
  }

  return null;
}

function extractLeadingPageTitle(question: string) {
  if (/^\s*compare\b/i.test(question)) return null;
  const match = question.match(
    /^(.+?)\s*[—–-]\s*(?:what'?s?(?:\s+the)?|how|why|who|when|the\s+core|tell|explain|describe|can you|give me)/i,
  );
  if (!match?.[1]) return null;
  const title = match[1].trim();
  if (/^compare\b/i.test(title)) return null;
  return title.length >= 8 ? title : null;
}

export function extractCompareTitles(question: string): { a: string; b: string } | null {
  const match = question.match(
    /\bcompare\s+(.+?)\s+and\s+(.+?)(?:\s*[—–-]|\s*[,;]|\s+what\b|\s+what'?s\b|\?|$)/i,
  );
  if (!match?.[1] || !match?.[2]) return null;
  const a = cleanComparePageTitle(match[1].trim());
  const b = cleanComparePageTitle(match[2].trim());
  if (a.length < 2 || b.length < 2) return null;
  return { a, b };
}

// ─── Workspace-wide listings ────────────────────────────────────────────────
// Questions with no person or project in them, answered from structured
// columns. The patterns are anchored so "tasks in progress for Tamanna" or
// "latest updates on Oscar" still reach the person/project rules below.

const LIST_LEAD = String.raw`(?:which|what|list|show(?:\s+me)?|get|give(?:\s+me)?|display|tell\s+me)`;
const ITEM_NOUN = String.raw`(?:tasks?|items?|work\s+items?|tickets?|issues?|pages?|projects?|work)`;
const STATUS_PHRASE = String.raw`(?:in[\s-]?progress|in[\s-]?development|in\s+dev|ongoing|active|being\s+worked\s+on|done|completed|finished)`;

const STATUS_LIST_PATTERNS = [
  // "Which tasks are currently in progress?" / "list all tasks in development"
  new RegExp(String.raw`^${LIST_LEAD}\s+(?:are\s+)?(?:all\s+)?(?:the\s+)?${ITEM_NOUN}\s+(?:are\s+|is\s+)?(?:currently\s+|still\s+|now\s+)?${STATUS_PHRASE}(?:\s+(?:right\s+now|currently|now|in\s+notion))?\s*[?.!]?$`, "i"),
  // "show in-progress tasks" / "what are the in progress tasks"
  new RegExp(String.raw`^${LIST_LEAD}\s+(?:are\s+)?(?:all\s+)?(?:the\s+)?(?:currently\s+)?${STATUS_PHRASE}\s+${ITEM_NOUN}(?:\s+(?:right\s+now|currently|now|in\s+notion))?\s*[?.!]?$`, "i"),
  // "what's in progress?" / "what is currently in development?"
  new RegExp(String.raw`^(?:what'?s|what\s+is|what\s+are)\s+(?:currently\s+|still\s+)?${STATUS_PHRASE}(?:\s+(?:right\s+now|currently|now))?\s*[?.!]?$`, "i"),
];

const POLICY_LIST_PATTERN =
  /^(?:what|which|list|show(?:\s+me)?|get|give(?:\s+me)?|display|are\s+there(?:\s+any)?|do\s+we\s+have(?:\s+any)?)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:(?:company|hr|our|navgurukul|official)\s+)?polic(?:ies|y\s+(?:documents?|docs?|pages?))\b(?!\s+(?:for|of|on|about)\s+\w)[^?]*\??$/i;

const RECENT_UPDATES_PATTERNS = [
  // "Summarize the latest project updates" / "show recent changes in notion"
  /^(?:(?:summarize|show(?:\s+me)?|list|give(?:\s+me)?|get|tell\s+me|what\s+are|what's|whats)\s+)?(?:me\s+)?(?:a\s+summary\s+of\s+)?(?:the\s+|all\s+)?(?:latest|recent|newest)\s+(?:project\s+|notion\s+|workspace\s+|team\s+)?(?:updates?|changes?|activity|edits?)(?:\s+(?:in|from|across)\s+(?:notion|the\s+workspace|navgurukul|all\s+projects))?\s*[?.!]?$/i,
  // "what's new?" / "what is new in notion"
  /^(?:what'?s|what\s+is)\s+new(?:\s+in\s+(?:notion|the\s+workspace))?\s*[?.!]?$/i,
  // "which pages were recently updated?"
  /^(?:what|which|show|list)\s+(?:pages?|tasks?|docs?|documents?)\s+(?:were|have\s+been|got|was)\s+(?:recently\s+)?(?:updated|edited|changed)(?:\s+recently)?\s*[?.!]?$/i,
  // "recently updated pages"
  /^(?:show\s+|list\s+)?(?:the\s+)?(?:recently|latest)\s+(?:updated|edited|changed)\s+(?:pages?|tasks?|docs?|documents?)\s*[?.!]?$/i,
];

function parseWorkspaceListingQuery(question: string): RulesQuery | null {
  const text = question.trim();

  if (STATUS_LIST_PATTERNS.some((pattern) => pattern.test(text))) {
    // "in development" / "being worked on" carry no done/active keyword: default to active.
    const status = parseRequestedStatus(text) ?? "active";
    return { kind: "status_list", status, raw: question, parserConfidence: 0.95 };
  }

  if (POLICY_LIST_PATTERN.test(text)) {
    return { kind: "policy_list", raw: question, parserConfidence: 0.95 };
  }

  if (RECENT_UPDATES_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: "recent_updates", raw: question, parserConfidence: 0.95 };
  }

  return null;
}

function parseQueryByRulesInternal(question: string): RulesQuery {
  const qn = preprocessQuestion(question);
  const q = normalize(qn);

  const workspaceListing = parseWorkspaceListingQuery(qn);
  if (workspaceListing) return workspaceListing;

  const activityQuery = parseActivityQuery(qn, q);
  if (activityQuery) return activityQuery;

  const possessiveTasksRegex = /^(?:what\s+about\s+)?([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})'s\s+(?:tasks?|work|projects?)(?:\?|$)/i;
  const possessiveTasksMatch = question.match(possessiveTasksRegex);
  if (possessiveTasksMatch) {
    const person = cleanPersonName(possessiveTasksMatch[1]);
    if (person) {
      return {
        kind: "assigned_list",
        personName: person,
        raw: question,
        parserConfidence: 0.95,
      };
    }
  }

  // A named-person request such as "I want only Pooja's data" is a
  // person-scoped workspace query, not a request for the full people
  // directory. Route it through the existing person activity lookup.
  const personDataMatch = question.match(
    /^(?:i\s+want|show\s+me|show|get|give\s+me|only)\s+(?:only\s+)?([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})(?:'s|’s)?\s+(?:data|details|information|records)(?:\s+(?:only|please))?[.?!]?\s*$/i,
  );
  if (personDataMatch?.[1]) {
    const person = cleanPersonName(personDataMatch[1]);
    if (person) {
      return {
        kind: "worked_on_list",
        personName: person,
        raw: question,
        parserConfidence: 0.95,
      };
    }
  }

  const membershipRegex = /^(?:is|does|are)\s+([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})\s+(?:working\s+on|work\s+on|part\s+of|contributing\s+to|associated\s+with)\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i;
  const membershipRegex2 = /^(?:is|are)\s+([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})\s+(?:on|in)\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i;
  const membershipRegex3 = /^(?:is|does|are)\s+([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})\s+(?:the\s+)?(?:owner|manager|pm|lead)\s+(?:of|for|on)\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i;

  const membershipMatch = question.match(membershipRegex) ?? question.match(membershipRegex2) ?? question.match(membershipRegex3);
  if (membershipMatch) {
    const person = cleanPersonName(membershipMatch[1]);
    const project = stripDocWords(membershipMatch[2]);
    if (person && project) {
      return {
        kind: "assignee_project_check",
        personName: person,
        docTitle: project,
        raw: question,
        parserConfidence: 0.95,
      };
    }
  }

  if (
    /^who\s+works\s+where[.?!]?\s*$/i.test(q) ||
    /^who\s+works?\s+on\s+what[.?!]?\s*$/i.test(q)
  ) {
    return { kind: "people_list", raw: question, parserConfidence: 0.95 };
  }

  const singleWordPeople = new RegExp(
    `^(?:${PEOPLE_PATTERN.source})[.?!]?\\s*$`, "i"
  );
  if (singleWordPeople.test(q)) {
    return { kind: "people_list", raw: question, parserConfidence: 0.90 };
  }

  const whoAreAll = new RegExp(
    `who\\s+(?:are\\s+all|all\\s+are)\\s+(?:the\\s+)?(?:${PEOPLE_PATTERN.source})\\b`, "i"
  );
  const listAllPeople = new RegExp(
    `^(?:${LIST_PATTERN.source})\\s+(?:all|every)\\s+(?:${PEOPLE_PATTERN.source})[.?!]?\\s*$`, "i"
  );
  const listPeople = new RegExp(
    `^(?:${LIST_PATTERN.source})\\s+(?:${PEOPLE_PATTERN.source})[.?!]?\\s*$`, "i"
  );
  const countPeople = new RegExp(
    `\\bhow\\s+many\\s+(?:total\\s+)?(?:${PEOPLE_PATTERN.source}|users)\\b`, "i"
  );
  const totalPeople = new RegExp(
    `\\btotal\\s+(?:number\\s+of\\s+)?(?:${PEOPLE_PATTERN.source}|users)\\b`, "i"
  );

  if (
    whoAreAll.test(q) ||
    listAllPeople.test(q) ||
    listPeople.test(q) ||
    countPeople.test(q) ||
    totalPeople.test(q) ||
    (/\b(?:list|show|get|display|who)\b.*\b(?:team\s+members?|people|members|users|devs)\b/i.test(q) &&
     !/\b(?:project|each\s+project|per\s+project|breakdown|by\s+project|project\s+wise|for|on|in)\b/i.test(q))
  ) {
    return { kind: "people_list", raw: question, parserConfidence: 0.95 };
  }

  if (/\bwhich\s+project\s+has\s+the\s+most\s+developers\b/i.test(q) || /\bprojects?\s+with\s+(?:the\s+)?most\s+devs\b/i.test(q)) {
    return { kind: "project_most_devs", raw: question, parserConfidence: 0.95 };
  }

  const memberBreakdownPatterns = [
    /\b(?:show|list|get|display|give)\s+(?:all\s+)?(?:projects?)\s+(?:with\s+)?(?:members?|people|team\s+members?|team\s+size|member\s+count)\b/i,
    /\b(?:project|project\s+wise)\s*(?:members?|people|member\s+count|team\s+size|strength)\b/i,
    /\b(?:which|what)\s+(?:projects?)\s+(?:have|has)\s+(?:how\s+many|the\s+most|most)\s+(?:members?|people|devs|developers)\b/i,
    /\bgroup\s+(?:by|per)\s+(?:project|team)\b/i,
    /\b(?:per|by)\s+project\s+(?:member|team|people|strength)\b/i,
    /\bbreakdown\s+(?:of\s+)?(?:members?|people|team)\s+(?:by|per)\s+(?:project|team)\b/i,
  ];
  if (memberBreakdownPatterns.some(p => p.test(q))) {
    return { kind: "project_member_breakdown", raw: question, parserConfidence: 0.90 };
  }

  const projectListPatterns = [
    /^(?:give|show|list|get|display|what\s+are)\s+(?:all\s+)?(?:the\s+)?(?:project\s+names?|projects?|list\s+of\s+projects?)(?:\s+(?:in|of|for|at)\s+(?:navgurukul|ng|the\s+workspace|workspace))?[.?!]?\s*$/i,
    /^(?:all\s+)?(?:project\s+names?|list\s+of\s+projects?)(?:\s+(?:in|of|for|at)\s+(?:navgurukul|ng|the\s+workspace|workspace))?[.?!]?\s*$/i,
    /\b(?:list|show|get|display|give)\s+(?:all\s+)?(?:the\s+)?(?:project\s+names?|projects?)\b/i,
    /\bwhat\s+are\s+(?:all\s+)?(?:the\s+)?(?:project\s+names?|projects?)\b/i,
    /\bwhich\s+projects?\s+(?:exist|are\s+there|do\s+we\s+have)\b/i,
    /\bprojects?\s+in\s+navgurukul\b/i,
    /\ball\s+projects?\s+(?:in|at|of)\b/i,
  ];
  if (projectListPatterns.some(p => p.test(q))) {
    return { kind: "project_list", raw: question, parserConfidence: 0.95 };
  }

  if (/\bwho\s+(?:is|are)\s+(?:the\s+)?(?:project\s+)?(?:manager|lead|pm)\s+(?:of|for|on)\b/i.test(q)) {
    const docTitle = extractAfter(question, [
      /who\s+(?:is|are)\s+(?:the\s+)?(?:project\s+)?(?:manager|lead|pm)\s+(?:of|for|on)\s+(.+?)(?:\?|$)/i,
    ]);
    return { kind: "project_manager_of", docTitle: docTitle ?? undefined, raw: question };
  }

  if (
    /^(?:show|list|get|display|what are the)\s+(?:all\s+)?(?:the\s+)?(?:assigned\s+)?(?:tasks?|issues?|tickets?|bugs?|work\s+items?)(?:\s+(?:assigned\s+)?to\s+me)?(?:\?|$)/i.test(q) ||
    /\bassigned\s+(?:tasks?|issues?|tickets?|bugs?|work\s+items?)(?:\?|$)/i.test(q)
  ) {
    return {
      kind: "assigned_list",
      raw: question,
      parserConfidence: 0.95,
    };
  }

  // Match "list task for [person] from [project] which are [status]"
  // Captures any status word including "in progress" / "active" / "done".
  // Group 1 = person, Group 2 = project name (stripDocWords removes trailing "project"),
  // Group 3 = status word/phrase.
  const statusScopedTaskMatch = question.match(
    /^(?:show|list|get|display|what\s+are|which)\s+(?:all\s+)?(?:the\s+)?(?:tasks?|issues?|tickets?|bugs?|work\s+items?)\s+(?:assigned\s+)?(?:to|for)\s+(.+?)\s+from\s+(?:the\s+)?(?:project\s+)?(.+?)\s+(?:which\s+are|that\s+are|that\s+were|which\s+were)\s+(done|completed|complete|finished|closed|resolved|in[\s-]?progress|in[\s-]?development|active|open|pending|ongoing|not[\s-]?started|testing|backlog|on[\s-]?hold)\s*\??$/i,
  );
  if (statusScopedTaskMatch?.[1] && statusScopedTaskMatch?.[2]) {
    const person = cleanPersonName(statusScopedTaskMatch[1]);
    // stripDocWords strips "project" from "notion chatbot project" → "notion chatbot"
    const project = stripDocWords(statusScopedTaskMatch[2]);
    const capturedStatus = (statusScopedTaskMatch[3] ?? "").toLowerCase().replace(/[\s-]+/g, " ").trim();
    const matchedStatus: RulesQuery["status"] =
      /^(?:done|completed|complete|finished|closed|resolved)$/.test(capturedStatus)
        ? "done"
        : /^(?:in ?progress|in ?development|active|open|pending|ongoing|not ?started|testing|backlog|on ?hold)$/.test(capturedStatus)
        ? "active"
        : undefined;
    if (person && project) {
      return {
        kind: "assigned_list",
        personName: person,
        docTitle: project,
        ...(matchedStatus ? { status: matchedStatus } : {}),
        raw: question,
        parserConfidence: 0.95,
      };
    }
  }

  const tasksAssignedToPersonInProjectMatch = question.match(
    /\b(?:which|what)\s+(?:tasks?|issues?|tickets?|bugs?|work\s+items?)\s+(?:are\s+)?assigned\s+to\s+(.+?)\s+in\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i,
  );
  if (tasksAssignedToPersonInProjectMatch?.[1] && tasksAssignedToPersonInProjectMatch?.[2]) {
    const person = cleanPersonName(tasksAssignedToPersonInProjectMatch[1]);
    const project = stripDocWords(tasksAssignedToPersonInProjectMatch[2]);
    if (person && project && !/^(?:the\s+)?(?:year\s+)?20\d{2}$/i.test(project.trim())) {
      return {
        kind: "assigned_list",
        personName: person,
        docTitle: project,
        raw: question,
        parserConfidence: 0.90,
      };
    }
  }

  const tasksAssignedToYearMatch = question.match(
    /\b(?:which|what)\s+(?:tasks?|issues?|tickets?|bugs?|work\s+items?)\s+(?:are\s+)?assigned\s+to\s+(.+?)(?:\s+in\s+(?:the\s+)?(?:year\s+)?(20\d{2}))?(?:\?|$)/i,
  );
  if (tasksAssignedToYearMatch?.[1]) {
    const person = cleanPersonName(tasksAssignedToYearMatch[1]);
    if (person) {
      const yearFromGroup = tasksAssignedToYearMatch[2];
      const year = yearFromGroup
        ? Number.parseInt(yearFromGroup, 10)
        : extractYearFromQuestion(question);
      return withYear(question, {
        kind: "assigned_list",
        personName: person,
        parserConfidence: 0.90,
        ...(year ? { year } : {}),
      });
    }
  }

  const assignedToDirectMatch = question.match(
    /^(?:show\s+)?assigned\s+to\s+([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,2})(?:\?|$)/i
  );
  if (assignedToDirectMatch?.[1]) {
    const person = cleanPersonName(assignedToDirectMatch[1]);
    if (person) {
      return {
        kind: "assigned_list",
        personName: person,
        raw: question,
        parserConfidence: 0.95,
      };
    }
  }

  const showTasksMatch = q.match(/^(?:show|list|get|display|tell\s+me|give\s+me|give|what\s+is|what\s+are)\s+(?:all\s+)?(?:of\s+)?(?:all\s+)?(?:the\s+)?(?:assigned\s+)?(?:tasks?|issues?|tickets?|bugs?|work\s+items?|projects?|project\s+names?)\s+(?:assigned\s+)?(?:to|for|of)\s+([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,3})/i)
    ?? q.match(/^(?:show|list|get|display|tell\s+me|give\s+me|give|what\s+is|what\s+are)?\s*(?:all\s+)?(?:of\s+)?(?:all\s+)?(?:the\s+)?(?:assigned\s+)?(?:tasks?|issues?|tickets?|bugs?|work\s+items?)\s+(?:assigned\s+)?(?:to|for|of)\s+([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,3})/i)
    ?? q.match(/^(?:show|list|get|display|tell\s+me|give\s+me|give)?\s*(?:all\s+)?(?:of\s+)?(?:all\s+)?(?:the\s+)?([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,3})'s\s+(?:assigned\s+)?(?:tasks?|issues?|tickets?|bugs?|work\s+items?|projects?|project\s+names?)/i);
  if (showTasksMatch) {
    const person = cleanPersonName(showTasksMatch[1]);
    if (person) {
      return {
        kind: "assigned_list",
        personName: person,
        raw: question,
        parserConfidence: 0.95,
      };
    }
  }

  const NOISE_PREFIXES = "(?:names?|name\\s+of\\s+|name|person\\s+name|person|user|developer|dev|member|team\\s+member)?\\s*";
  const workingOnMatch = q.match(new RegExp(`\\b(?:what|which)\\s+(?:is|are|has|have)\\s+${NOISE_PREFIXES}([a-z][a-z'.-]*(?:\\s+[a-z][a-z'.-]*){0,2})\\s+(?:currently\\s+)?(?:(?:been|beed|beeng|bin)\\s+)?(?:working\\s+on|worked\\s+on|assigned\\s+to|works?\\s+on)\\b`, "i"))
    ?? q.match(new RegExp(`\\b(?:what|which)\\s+(?:projects?|tasks?|work)\\s+${NOISE_PREFIXES}([a-z][a-z'.-]*(?:\\s+[a-z][a-z'.-]*){0,2})\\s+(?:is|are|has|have)\\s+(?:currently\\s+)?(?:(?:been|beed|beeng|bin)\\s+)?(?:working\\s+on|worked\\s+on|assigned\\s+to|works?\\s+on)\\b`, "i"))
    ?? q.match(new RegExp(`\\b(?:what|which)\\s+(?:projects?|tasks?|work)\\s+${NOISE_PREFIXES}(?:is|are|has|have)\\s+${NOISE_PREFIXES}([a-z][a-z'.-]*(?:\\s+[a-z][a-z'.-]*){0,2})\\s+(?:currently\\s+)?(?:(?:been|beed|beeng|bin)\\s+)?(?:working\\s+on|worked\\s+on|assigned\\s+to|works?\\s+on)\\b`, "i"))
    ?? q.match(/\b([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})\s+(?:is|are|has|have)?\s*(?:currently\s+)?(?:working\s+on|worked\s+on|assigned\s+to|works?\s+on)\s+(?:on\s+)?(?:which|what)\s+(?:tasks?|projects?|work)\b/i)
    ?? q.match(/\b([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})\s+(?:has|have|had)\s+(?:(?:been|beed|beeng|bin)\s+)?(?:working\s+on|worked\s+on|worked|done|doing)\s+(?:on\s+)?(?:which|what)\s+(?:tasks?|projects?|work)\b/i)
    ?? q.match(/\b(?:projects?|tasks?|work)\s+(?:worked\s+on|assigned\s+to)\s+by\s+([a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2})/i);
  if (workingOnMatch?.[1]) {
    const person = cleanPersonName(workingOnMatch[1]);
    if (person) {
      return {
        kind: "assigned_list",
        personName: person,
        raw: question,
        parserConfidence: 0.95,
      };
    }
  }

  const planMatch = question.match(
    /\b(?:weekly|monthly|today|yesterday|daily)?\s*plans?\s+(?:for|of)\s+([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,2})(?:\?|$)/i
  ) ?? question.match(
    /\b([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,2})'s\s+(?:weekly|monthly|today|yesterday|daily)?\s*plans?(?:\?|$)/i
  ) ?? question.match(
    /\b(?:what|which|show|list)\b.*\bplans?\b.*\b(?:for|of)?\s+([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,2})(?:\?|$)/i
  );
  if (planMatch?.[1]) {
    const person = cleanPersonName(planMatch[1]);
    if (person) {
      return withYear(question, {
        kind: "assigned_list",
        personName: person,
        parserConfidence: 0.90,
      });
    }
  }

  if (
    /\bwho\s+(?:is\s+)?assigned\s+to\b/i.test(q) ||
    /\bwho\s+(?:is\s+)?working\s+on\b/i.test(q) ||
    /\bwho\s+works\s+on\b/i.test(q) ||
    /\bwho\s+are\s+all\s+(?:the\s+)?(?:developers|devs|people|team\s+members)\s+(?:on|working\s+on|assigned\s+to)\b/i.test(q) ||
    /\b(?:developers|devs|people|team\s+members)\s+(?:on|working\s+on|assigned\s+to)\b/i.test(q) ||
    /\bassignee\s+of\b/i.test(q) ||
    /\b(?:how\s+many|number\s+of)\s+(?:people|members|team\s+members|devs|developers|engineers)\s+(?:are\s+)?(?:working|work(?:ing)?)\s+(?:on\s+)?(?:the\s+)?(?:project\s+)?/i.test(q)
  ) {
    const docTitle = extractAfter(question, [
      /who\s+(?:is\s+)?assigned\s+to\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /who\s+(?:is\s+)?working\s+on\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /who\s+works\s+on\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /who\s+are\s+all\s+(?:the\s+)?(?:developers|devs|people|team\s+members)\s+(?:on|working\s+on|assigned\s+to)\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /(?:developers|devs|people|team\s+members)\s+(?:on|working\s+on|assigned\s+to)\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /assignee\s+of\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /(?:how\s+many|number\s+of)\s+(?:people|members|team\s+members|devs|developers|engineers)\s+(?:are\s+)?(?:working|work(?:ing)?)\s+(?:on\s+)?(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i,
    ]);
    if (docTitle) {
      return { kind: "assigned_to_of", docTitle: stripDocWords(docTitle), raw: question, parserConfidence: 0.95 };
    }
  }

  const personAssignedTopicMatch = question.match(
    /(?:assigned|assign|given)\s+to\s+(.+?)\s+(?:for|in|on|about|related to)\s+(.+?)(?:\?|$)/i,
  );
  if (personAssignedTopicMatch?.[1] && personAssignedTopicMatch?.[2]) {
    const person = cleanPersonName(personAssignedTopicMatch[1]);
    const project = stripDocWords(personAssignedTopicMatch[2]);
    if (person && project && !/^(?:the\s+)?(?:year\s+)?20\d{2}$/i.test(project.trim())) {
      return {
        kind: "assigned_list",
        personName: person,
        docTitle: project,
        raw: question,
        parserConfidence: 0.70,
      };
    }
  }

  if (
    /\b(all|list|show)\b.*\b(docs?|documents?|pages?)\b.*\bowned by\b/i.test(q) ||
    /\b(?:pages?|docs?|documents?)\s+owned\s+by\b/i.test(q) ||
    /\bdocs?\s+owned\s+by\b/i.test(q) ||
    /\bwhich\s+(docs?|documents?|pages?)\s+have\b.*\bas\s+owner\b/i.test(q)
  ) {
    const personName = extractAfter(question, [
      /(?:pages?|docs?|documents?)\s+owned\s+by\s+(.+?)(?:\?|$)/i,
      /owned by\s+(.+?)(?:\s+as\s+owner)?(?:\?|$)/i,
      /which\s+docs?\s+have\s+(.+?)\s+as\s+owner/i,
    ]);
    return { kind: "owner_list", personName: cleanPersonName(personName) ?? undefined, raw: question };
  }

  if (
    /\b(all|list|show)\b.*\b(docs?|documents?|pages?)\b.*\bcreated by\b/i.test(q) ||
    /\bdocs?\s+created\s+by\b/i.test(q)
  ) {
    const personName = extractAfter(question, [/created by\s+(.+)$/i]);
    return { kind: "created_by_list", personName: personName ?? undefined, raw: question };
  }

  if (
    /\b(mostly|most)\s+active\b/i.test(q) ||
    /\bwhat\s+(?:did|has|have)\s+.+\s+(?:work|worked)\s+on\b/i.test(q) ||
    /\bactivity\s+(?:for|of|by)\b/i.test(q) ||
    /\b(?:give me|show|list|provide)?\s*(?:data|docs?|tasks?|projects?)?\s*(?:of|about|related to)?\s*\w+.*\bthat\s+\w+.*\b(worked|workd|working|works|work)\b/i.test(q) ||
    /\bwhat\s+(?:tasks?|projects?|work)\s+\w+\s+(?:works|work)\b/i.test(q) ||
    /\b(?:what|which|show|list|all)\b.*\b(tasks?|projects?|work)\b.*\b(?:assigned|assign|given)\b.*\bto\s+\w/i.test(q) ||
    /\b(worked|working)\s+on\s+by\b/i.test(q)
  ) {
    const personName = extractAfter(question, [
      /what\s+did\s+(.+?)\s+work\s+on/i,
      /activity\s+(?:for|of|by)\s+(.+?)(?:\?|$)/i,
      /\b(?:on|about|for|of)\s+([A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,2})\s+(?:tasks?|projects?|work)\b/i,
      /what\s+(?:tasks?|projects?|work)\s+(.+?)\s+(?:has|have|had|is|are)\s+(?:been|beed|beeng|bin\s+)?(?:worked|workd|working|done|doing)(?:\s+on)?/i,
      /what\s+(?:tasks?|projects?|work)\s+(.+?)\s+(?:works|work)\b/i,
      /(?:total|all|list|show|which|what)\s+(?:tasks?|projects?|work)\s+(.+?)\s+(?:has\s+(?:been|beed|beeng|bin)?\s+|have\s+(?:been|beed|beeng|bin)?\s+|is\s+|are\s+)?(?:working|worked|done|doing)/i,
      /(?:total|all|list|show)\s+(?:tasks?|projects?)\s+(?:for|of|by)\s+(.+)$/i,
      /what\s+has\s+(.+?)\s+(?:been|beed|beeng|bin)\s+(working|worked)/i,
      /worked\s+on\s+by\s+(.+)$/i,
      /\btasks?\s+(?:by|of|for)\s+(.+)$/i,
    ]);
    const cleanedPerson = cleanPersonName(personName);
    return withYear(question, {
      kind: "worked_on_list",
      personName: cleanedPerson ?? undefined,
      parserConfidence: cleanedPerson ? 0.95 : 0.6,
    });
  }

  const personOwnsProjectsMatch = question.match(
    /\b(?:which|what)\s+projects?\s+(?:does|do)\s+(.+?)\s+own\b/i,
  );
  if (personOwnsProjectsMatch?.[1]) {
    const person = cleanPersonName(personOwnsProjectsMatch[1]);
    if (person) {
      return { kind: "owner_list", personName: person, raw: question };
    }
  }

  const personIsOwnerOfMatch = question.match(
    /\b(?:which|what)\s+projects?\s+(?:is|are)\s+(.+?)\s+the\s+owner\s+of/i,
  );
  if (personIsOwnerOfMatch?.[1]) {
    const person = cleanPersonName(personIsOwnerOfMatch[1]);
    if (person) {
      return { kind: "owner_list", personName: person, raw: question };
    }
  }

  const whoOwnDashMatch = question.match(/\bwho\s+owns?\s*[-–—]\s*(.+?)(?:\?|$)/i);
  if (whoOwnDashMatch?.[1]) {
    const docTitle = cleanPageTitle(whoOwnDashMatch[1].trim());
    if (docTitle.length >= 2) {
      return { kind: "owner_of", docTitle, raw: question };
    }
  }

  if (
    /\bwho\s+(is\s+the\s+)?owner\s+of\b/i.test(q) ||
    /\bowner\s+of\b/i.test(q) ||
    /\bwho\s+owns\b/i.test(q)
  ) {
    const docTitle = extractAfter(question, [
      /who\s+owns?\s*[-–—]\s*(.+?)(?:\?|$)/i,
      /who\s+owns\s+(?:the\s+)?(.+)$/i,
      /owner\s+of\s+(?:the\s+)?(.+)$/i,
      /who\s+(?:is\s+the\s+)?owner\s+of\s+(?:the\s+)?(.+)$/i,
    ]);
    return { kind: "owner_of", docTitle: docTitle ?? undefined, raw: question };
  }

  if (/\bwho\s+created\b/i.test(q) || /\bcreator\s+of\b/i.test(q) || /\bwho\s+(?:made|wrote|authored)\b/i.test(q)) {
    const docTitle = extractAfter(question, [
      /who\s+created\s+(?:the\s+)?(.+)$/i,
      /creator\s+of\s+(?:the\s+)?(.+)$/i,
      /who\s+(?:made|wrote|authored)\s+(?:the\s+)?(.+)$/i,
    ]);
    return { kind: "created_by_of", docTitle: docTitle ?? undefined, raw: question, parserConfidence: 0.95 };
  }

  if (/\bwhat\s+(type|kind)\s+(is|of)\b/i.test(q) || /\btype\s+of\b/i.test(q)) {
    const docTitle = extractAfter(question, [
      /what\s+(?:type|kind)\s+is\s+(?:the\s+)?(.+)$/i,
      /what\s+is\s+the\s+(?:type|kind)\s+of\s+(?:the\s+)?(.+)$/i,
      /type\s+of\s+(?:the\s+)?(.+)$/i,
    ]);
    return { kind: "type_of", docTitle: docTitle ?? undefined, raw: question };
  }

  if (/\bblockers?\b/i.test(q)) {
    const workspaceWide =
      /\b(?:navgurukul|ng)\b/i.test(q) && /\bworkspace\b/i.test(q);
    const scope = workspaceWide
      ? undefined
      : extractAfter(question, [
          /blockers?\s+(?:in|across|for)\s+(?:the\s+)?(?:projects?\s+in\s+)?(.+?)(?:\?|$)/i,
          /(?:all|every)\s+(?:the\s+)?blockers?\s+(?:in|for)\s+(.+?)(?:\?|$)/i,
          /blockers?\s+in\s+(?:the\s+)?(.+?)\s+projects?/i,
        ]);
    return {
      kind: "blocker_list",
      docTitle: scope ? stripDocWords(scope) : undefined,
      raw: question,
    };
  }

  if (
    /\b(eta|estimated completion|completion date|target date)\b/i.test(q) ||
    /\bwhen\s+will\b.+\b(?:complete|done|ready|ship)\b/i.test(q)
  ) {
    const docTitle = extractAfter(question, [
      /(?:eta|deadline|estimated completion)\s+(?:for\s+)?(?:completion\s+of\s+)?(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i,
      /completion\s+of\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\?|$)/i,
      /when\s+will\s+(?:the\s+)?(?:project\s+)?(.+?)\s+(?:be\s+)?(?:complete|done|ready)/i,
    ]);
    if (docTitle && docTitle.length >= 3) {
      return { kind: "project_eta", docTitle: stripDocWords(docTitle), raw: question };
    }
  }

  if (
    /\b(?:current\s+)?progress\s+on\b/i.test(q) ||
    /\bhow\s+is\s+.+\s+(?:progress|going)\b/i.test(q) ||
    /\bwhat\s+is\s+the\s+status\s+of\b/i.test(q) ||
    /\bstatus\s+of\b/i.test(q)
  ) {
    const docTitle = extractAfter(question, [
      /(?:what\s+is\s+the\s+)?(?:current\s+)?progress\s+on\s+(?:the\s+(?:project\s+)?)?(.+?)(?:\?|$)/i,
      /how\s+is\s+(?:the\s+(?:project\s+)?)?(.+?)\s+(?:progress|going)/i,
      /status\s+of\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /what\s+is\s+the\s+status\s+of\s+(?:the\s+)?(.+?)(?:\?|$)/i,
    ]);
    if (docTitle && docTitle.length >= 2) {
      return { kind: "status_of", docTitle: stripDocWords(docTitle), raw: question };
    }
  }

  const compareTitles = extractCompareTitles(question);
  if (compareTitles) {
    return {
      kind: "compare_pages",
      docTitle: compareTitles.a,
      compareTitleB: compareTitles.b,
      raw: question,
    };
  }

  if (
    /\bonboarding\s+tasks?\b/i.test(q) ||
    (/\bnew\s+hire\b/i.test(q) && /\btasks?\b/i.test(q) && /\b(?:complete|need|do)\b/i.test(q))
  ) {
    return { kind: "onboarding_tasks", raw: question };
  }

  if (/\brisks?\b/i.test(q)) {
    const riskTopic = extractAfter(question, [
      /risks?\s+mentioned\s+for\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /(?:main\s+)?risks?\s+(?:mentioned\s+)?(?:for|in|of|around)\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /risks?\s+(?:for|in|of)\s+(?:the\s+)?(.+?)(?:\?|$)/i,
    ]);
    if (riskTopic && riskTopic.length >= 2) {
      return { kind: "risks_for", docTitle: stripDocWords(riskTopic) || riskTopic, raw: question };
    }
  }

  const projectCostMatch = question.match(
    /^(.+?)\s+project\s+what\s+is\s+the\s+(cost\s+estimation|cost\s+estimate|budget)(?:\?|$)/i,
  );
  if (projectCostMatch?.[1]) {
    const topic = stripDocWords(projectCostMatch[1].trim());
    if (topic.length >= 3) {
      return { kind: "page_about", docTitle: topic, raw: question };
    }
  }

  if (/\b(cost\s+estimation|cost\s+estimate|what\s+is\s+the\s+budget)\b/i.test(q)) {
    const topicFromStart = question.match(/^(.+?)\s+(?:project\s+)?(?:what\s+is|what's).*(?:cost|budget)/i);
    const topic = topicFromStart?.[1] ? stripDocWords(topicFromStart[1]) : "";
    if (topic.length >= 4) {
      return { kind: "page_about", docTitle: topic, raw: question };
    }
  }

  const leadingTitle = extractLeadingPageTitle(question);
  if (leadingTitle) {
    return { kind: "page_about", docTitle: leadingTitle, raw: question };
  }

  const projectSummaryTopic = extractProjectSummaryTopic(question);
  if (projectSummaryTopic) {
    return { kind: "project_summary", docTitle: projectSummaryTopic, raw: question, parserConfidence: 0.90 };
  }

  if (isCrossDocSummaryQuestion(question)) {
    const topic = extractCrossDocSummaryTopic(question);
    return { kind: "semantic", docTitle: topic, raw: question };
  }

  if (
    /\b(summarize|summar(?:y|ize|ry)|summary\s+of|provide\s+(?:a\s+)?summar|give\s+(?:me\s+)?(?:a\s+)?summar)\b/i.test(q) ||
    /\bwhat\s+is\b.+\bfor(?:\?|$)/i.test(q) ||
    /\bwhat'?s\s+happening\b/i.test(q)
  ) {
    const docTitle = extractPageTitle(qn, [
      /(?:provide|give)(?:\s+me)?\s+(?:a\s+)?summar(?:y|ize|ry)\s+(?:of|for)\s*[-–—]?\s*(.+?)(?:\?|$)/i,
      /(?:summarize|summerrize|summary)\s*[-–—]\s*(.+?)(?:\?|$)/i,
      /summarize\s+(?:what\s+)?(?:the\s+)?(.+?)\s+is\s+for(?:\?|$)/i,
      /(?:summarize|summary\s+of)\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /summary\s+of\s+(?:the\s+)?(.+?)(?:\?|$)/i,
      /(?:what is|what's)\s+(?:the\s+)?(.+?)\s+for(?:\?|$)/i,
      /what'?s\s+happening\s+(?:with|on|in)?\s*(?:the\s+)?(.+?)(?:\?|$)/i,
    ]);
    if (docTitle && looksLikeSinglePageTitle(docTitle)) {
      if (
        /\bsummar/i.test(q) &&
        docTitle.split(/\s+/).length <= 3 &&
        !/[-–—]/.test(docTitle) &&
        !/\b(hub|report|platform|session|proposal)\b/i.test(docTitle)
      ) {
        return { kind: "semantic", docTitle: stripDocWords(docTitle), raw: question };
      }
      return { kind: "page_about", docTitle, raw: question };
    }
  }

  if (/\b(?:tell\s+me\s+(?:more\s+)?about|more\s+about|details|info|information)\s+(?:of|about|for|on)?\s*(.+?)(?:\?|$)/i.test(q) || /^(?:show\s+)?(.+?)\s+(?:details|info|information)\??$/i.test(q)) {
    const match = question.match(/\b(?:tell\s+me\s+(?:more\s+)?about|more\s+about|details|info|information)\s+(?:of|about|for|on)?\s*(.+?)(?:\?|$)/i) ?? question.match(/^(?:show\s+)?(.+?)\s+(?:details|info|information)\??$/i);
    const doc = stripDocWords(match?.[1] || "");
    if (doc) {
      return { kind: "page_about", docTitle: doc, raw: question, parserConfidence: 0.95 };
    }
  }

  if (
    /\b(all|every|list|show|give me|provide)\b.{0,30}\b(data|docs?|documents?|pages?|tasks?|info|information|details?|related)\b/i.test(
      q,
    ) ||
    /\b(related|about)\b.{0,20}\b(all|every|complete|full)\b/i.test(q) ||
    /\ball.{0,20}(related|about)\b/i.test(q)
  ) {
    const topic = extractAfter(question, [
      /(?:all|every|list|show|give me|provide)\s+(?:me\s+)?(?:docs?|documents?|pages?|tasks?|data|info)\s+(?:related\s+to|about)\s+(.+?)(?:\?|$)/i,
      /(?:all|every|list|show|give me|provide)\s+(?:me\s+)?(.+?)\s+(?:related|about|data|docs?|documents?|tasks?|info|details?)/i,
      /(.+?)\s+related\s+all/i,
      /all\s+(.+?)\s+(?:related|data|docs?|tasks?|info)/i,
      /^(.+?)\s+related\b/i,
    ]);
    if (topic && topic.length >= 2) {
      return { kind: "topic_list", docTitle: topic, raw: question };
    }
  }

  return { kind: "semantic", raw: question };
}

export function extractProjectSummaryTopic(question: string) {
  const q = question.trim();
  if (/\bsummarize\s+what\b/i.test(q) || /\bwhat\b.+\bis\s+for\b/i.test(q)) {
    return null;
  }

  const hasProgramIntent =
    (/\b(summarize|summary|overview|everything)\b/i.test(q) &&
      (/\bproject\b/i.test(q) || /\boverview\b/i.test(q) || /\beverything\b/i.test(q))) ||
    /\bwhat\s+is\s+(?:the\s+)?.+\s+project\s*\??$/i.test(q);

  if (!hasProgramIntent) return null;

  const patterns = [
    /\b(?:summarize|summary of|give me an overview of|overview of|everything about|give me everything about)\s+(?:the\s+)?(.+?)(?:\s+project)?\s*\??$/i,
    /\b(?:describe|explain)\s+(?:the\s+)?(.+?)\s+project\s*\??$/i,
    /\bwhat\s+is\s+(?:the\s+)?(.+?)\s+project\s*\??$/i,
  ];
  for (const pattern of patterns) {
    const match = question.match(pattern);
    if (!match?.[1]) continue;
    const topic = match[1]
      .replace(/\s+project\s*$/i, "")
      .replace(/[?!.,;]+$/g, "")
      .trim();
    const cleaned = stripDocWords(topic) || topic;
    if (cleaned.length >= 1 && !/^(the|a|an|this|that)$/i.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

function parseRequestedStatus(question: string): RulesQuery["status"] {
  if (/\b(?:done|completed|complete|finished|closed|resolved)\b/i.test(question)) return "done";
  if (/\b(?:active|open|pending|in[\s-]?progress|ongoing)\b/i.test(question)) return "active";
  return undefined;
}

export function parseQueryByRules(question: string): RulesQuery {
  const parsed = parseQueryByRulesInternal(question);
  const status = parseRequestedStatus(question);
  return status ? { ...parsed, status } : parsed;
}

/** @deprecated Prefer {@link resolveQuery} from `@/lib/query/resolve-query`. */
export { parseQueryByRules as parseQuery };

// ─── Rule Confidence Scoring ──────────────────────────────────────────────

export enum RuleConfidence {
  HIGH = 0.90,
  MEDIUM = 0.60,
  LOW = 0.45
}

const HIGH_PRECISION_KINDS = new Set<QueryKind>([
  "assigned_to_of",
  "status_of",
  "project_manager_of",
  "owner_of",
  "created_by_of",
  "type_of",
  "compare_pages",
  "onboarding_tasks",
  "blocker_list",
  "project_eta",
  "team_activity",
  "team_roster",
  "people_list",
  "project_list",
  "analytics"
]);

const NEEDS_PERSON = new Set<QueryKind>([
  "owner_list",
  "created_by_list",
  "assigned_list",
  "worked_on_list",
  "activity_summary",
]);

const NEEDS_TITLE = new Set<QueryKind>([
  "owner_of",
  "created_by_of",
  "assigned_to_of",
  "project_manager_of",
  "topic_list",
  "type_of",
  "status_of",
  "page_about",
  "project_summary",
  "team_activity",
  "team_roster",
  "blocker_list",
  "project_eta",
  "risks_for",
]);

export const NOISY_ENTITY = /^(is|was|are|were|only|one|what|who|which|task|tasks|project|projects|work|manager|lead)$/i;

function entityQuality(parsed: Omit<ParsedQuery, "confidence" | "source">) {
  let score = 1;
  if (parsed.personName && (parsed.personName.length < 2 || NOISY_ENTITY.test(parsed.personName))) {
    score -= 0.45;
  }
  if (parsed.docTitle && (parsed.docTitle.length < 2 || NOISY_ENTITY.test(parsed.docTitle))) {
    score -= 0.45;
  }
  return Math.max(0, score);
}

export function scoreRegexParse(
  parsed: Omit<ParsedQuery, "confidence" | "source">,
): number {
  const entity = entityQuality(parsed);

  if (parsed.parserConfidence !== undefined) {
    return parsed.parserConfidence * entity;
  }

  if (parsed.kind === "semantic") return 0.15;

  if (NEEDS_PERSON.has(parsed.kind) && !parsed.personName?.trim()) {
    return 0.05;
  }
  if (NEEDS_TITLE.has(parsed.kind) && !parsed.docTitle?.trim()) {
    return 0.05;
  }

  if (entity < 0.6) return 0.35;

  if (HIGH_PRECISION_KINDS.has(parsed.kind)) {
    const needsTitle = [
      "assigned_to_of",
      "status_of",
      "project_manager_of",
      "owner_of",
      "created_by_of",
      "type_of",
      "compare_pages",
      "project_eta",
      "team_activity",
      "team_roster",
    ].includes(parsed.kind);
    if (needsTitle && !parsed.docTitle?.trim()) return 0.4;
    if (parsed.kind === "compare_pages" && !parsed.compareTitleB?.trim()) return 0.4;
    return RuleConfidence.HIGH * entity;
  }

  if (parsed.kind === "assigned_list" && parsed.personName) return RuleConfidence.HIGH * entity;
  if (parsed.kind === "activity_summary" && parsed.personName) return RuleConfidence.HIGH * entity;
  if (parsed.kind === "worked_on_list" && parsed.personName) return RuleConfidence.HIGH * entity;
  if (parsed.kind === "page_about" && parsed.docTitle && parsed.docTitle.length >= 6) {
    return RuleConfidence.MEDIUM * entity;
  }
  if (parsed.kind === "project_summary" && parsed.docTitle) return RuleConfidence.MEDIUM * entity;
  if (parsed.kind === "risks_for" && parsed.docTitle) return RuleConfidence.MEDIUM * entity;

  if (parsed.kind === "topic_list") {
    return RuleConfidence.LOW * entity;
  }

  return RuleConfidence.MEDIUM * entity;
}

export function withRegexScores(
  parsed: Omit<ParsedQuery, "confidence" | "source">,
): ParsedQuery {
  return {
    ...parsed,
    confidence: scoreRegexParse(parsed),
    source: "regex",
  };
}
