/**
 * SQL answers — lookup owners, status, assignments, summaries from `notion_pages`.
 *
 * Direct SQL query here. If this returns null, the chat pipeline falls back to RAG.
 */
import { escapeLike, query, getPeopleDirectory } from "@/lib/db";
import type {
  ActivityRow,
  NotionPageRow,
  WorkedOnRow,
} from "@/lib/shared/notion-types";
import { normalizePersonNameForMatch, isWorkspaceScope, personDedupeKey } from "@/lib/query/normalize";
import { isNoiseTopic } from "@/lib/query/rules";
import type { ParsedQuery } from "@/lib/query/types";
import {
  compactSnippet,
  formatCompareAnswer,
  formatCompactListItem,
  formatDetailedListItem,
  formatCostEstimationPage,
  formatPageCard,
  formatDisplayLink,
  stripNotionBodyRaw,
} from "@/lib/sql/format-display";
import {
  extractPeopleFromContent,
  splitPersonField,
  filterPagesForProjectTopic,
  primaryTopicToken,
  aggregatePeopleOnProject,
  extractProjectScopeTopic,
  fetchProjectPages,
} from "@/lib/sql/team-roster";
import {
  buildPersonMatchParams,
  personColumnMatchSql,
  personColumnsMatchSql,
  calculateActivityScore,
  findPersonActivityRows,
} from "@/lib/sql/activity";

const SQL_RESULT_LIMIT = 20;
const HISTORICAL_PROJECT_LIMIT = 50;

const ACTIVE_STATUSES = new Set([
  "in progress",
  "testing",
  "scoping",
  "not started",
  "blocked",
  "on hold",
]);

function isActiveStatus(status: string | null | undefined) {
  if (!status?.trim()) return false;
  return ACTIVE_STATUSES.has(status.trim().toLowerCase());
}

function normalizeTopic(value: string) {
  return value
    .replace(
      /\b(projects?|tasks?|work|worked|data|docs?|documents?|pages?)\b/gi,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function normalizedStatusValue(value: string | null | undefined) {
  return (value ?? "").toLowerCase().replace(/[^a-z]+/g, " ").trim();
}

function compactStatusValue(value: string | null | undefined) {
  return normalizedStatusValue(value).replace(/\s+/g, "");
}

function rowMatchesRequestedStatus(
  row: Pick<NotionPageRow, "status" | "content">,
  requested: ParsedQuery["status"],
) {
  if (!requested) return true;
  const directStatus = compactStatusValue(row.status);
  const contentStatus = compactStatusValue(
    row.content?.match(/(?:status|state)\s*[:|-]\s*([^\n|]+)/i)?.[1],
  );
  const normalized = directStatus || contentStatus;
  if (requested === "done") {
    // Exact matches: done, completed, finished, closed, resolved
    // Also match compound variants like 'releaseddone', 'closeddone' (from 'Released/ Done')
    return /^(done|completed|complete|finished|closed|resolved)$/.test(normalized)
      || normalized.endsWith("done")
      || normalized.endsWith("completed")
      || normalized.endsWith("finished")
      || normalized.endsWith("closed")
      || normalized.endsWith("resolved");
  }
  return /^(inprogress|indevelopment|indev|wip|active|pending|ongoing|testing|uat|inreview|qa)$/.test(normalized)
    || normalized.includes("inprogress")
    || normalized.includes("indevelopment")
    || normalized.includes("indev");
}

function rowMatchesProject(row: Pick<NotionPageRow, "title" | "content" | "parent_database_title">, topic: string) {
  const parent = row.parent_database_title?.trim().toLowerCase();
  const requested = topic.trim().toLowerCase();
  if (parent && (parent === requested || parent.includes(requested) || requested.includes(parent))) return true;
  return filterPagesForProjectTopic(topic, [row], { requireAllTokens: true }).length > 0;
}

function resolveDateRange(rawQuery: string): { dateStart: string | null; dateEnd: string | null } {
  const q = rawQuery.toLowerCase();
  const now = new Date();
  const currentYear = now.getUTCFullYear();

  // Support explicit dates: e.g. "23 july 2026", "july 23, 2026", "2026-07-23", "23-07-2026"
  const months = "january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec";
  const MONTH_MAP: Record<string, number> = {
    january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3, may: 4,
    june: 5, jun: 5, july: 6, jul: 6, august: 7, aug: 7, september: 8, sep: 8, sept: 8,
    october: 9, oct: 9, november: 10, nov: 10, december: 11, dec: 11
  };

  // 0. "from X to Y" range — e.g. "from 5 april 2026 to 14 october 2026"
  const rangeSep = /\bfrom\s+(.+?)\s+to\s+(.+?)(?:\s*$|\?)/i;
  const rangeMatch = rawQuery.match(rangeSep);
  if (rangeMatch) {
    const startPart = rangeMatch[1].trim();
    const endPart   = rangeMatch[2].trim();

    function parseSingleDate(text: string): Date | null {
      const t = text.toLowerCase();
      // "5 april 2026" / "5th april 2026" / "5 april"
      const p1 = new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})(?:\\s+(20\\d{2}))?`, "i");
      const m1 = t.match(p1);
      if (m1) {
        const d = parseInt(m1[1], 10);
        const mo = MONTH_MAP[m1[2].toLowerCase()];
        const yr = m1[3] ? parseInt(m1[3], 10) : currentYear;
        return new Date(Date.UTC(yr, mo, d));
      }
      // "april 5, 2026" / "april 5 2026" / "april 5"
      const p2 = new RegExp(`(${months})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(20\\d{2}))?`, "i");
      const m2 = t.match(p2);
      if (m2) {
        const mo = MONTH_MAP[m2[1].toLowerCase()];
        const d  = parseInt(m2[2], 10);
        const yr = m2[3] ? parseInt(m2[3], 10) : currentYear;
        return new Date(Date.UTC(yr, mo, d));
      }
      // "2026-04-05" / "2026/04/05"
      const p3 = /(20\d{2})[-/](\d{1,2})[-/](\d{1,2})/;
      const m3 = t.match(p3);
      if (m3) {
        return new Date(Date.UTC(parseInt(m3[1]), parseInt(m3[2]) - 1, parseInt(m3[3])));
      }
      // "05-04-2026"
      const p4 = /(\d{1,2})[-/](\d{1,2})[-/](20\d{2})/;
      const m4 = t.match(p4);
      if (m4) {
        return new Date(Date.UTC(parseInt(m4[3]), parseInt(m4[2]) - 1, parseInt(m4[1])));
      }
      // Named month only: "april 2026" / "october 2026"
      const p5 = new RegExp(`(${months})(?:\\s+(20\\d{2}))?`, "i");
      const m5 = t.match(p5);
      if (m5) {
        const mo = MONTH_MAP[m5[1].toLowerCase()];
        const yr = m5[2] ? parseInt(m5[2], 10) : currentYear;
        return new Date(Date.UTC(yr, mo, 1));
      }
      return null;
    }

    const startDate = parseSingleDate(startPart);
    const endDateRaw = parseSingleDate(endPart);
    if (startDate && endDateRaw) {
      // End date is inclusive — advance by 1 day so SQL uses strict <
      const endDate = new Date(endDateRaw);
      endDate.setUTCDate(endDate.getUTCDate() + 1);
      return { dateStart: startDate.toISOString(), dateEnd: endDate.toISOString() };
    }
  }

  const explicitYearMatch = q.match(/\b(20\d{2})\b/);
  const explicitYear = explicitYearMatch ? parseInt(explicitYearMatch[1], 10) : null;

  // 1. "23 july 2026" or "23rd july 2026" or "23 july"
  const pattern1 = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})(?:\\s+(20\\d{2}))?\\b`, "i");
  const match1 = q.match(pattern1);
  if (match1) {
    const day = parseInt(match1[1], 10);
    const month = MONTH_MAP[match1[2].toLowerCase()];
    const yearVal = match1[3] ? parseInt(match1[3], 10) : (explicitYear ?? currentYear);
    const start = new Date(Date.UTC(yearVal, month, day, 0, 0, 0, 0));
    const end = new Date(Date.UTC(yearVal, month, day + 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  // 2. "july 23, 2026" or "july 23 2026" or "july 23"
  const pattern2 = new RegExp(`\\b(${months})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,?(?:\\s+(20\\d{2}))?\\b`, "i");
  const match2 = q.match(pattern2);
  if (match2) {
    const month = MONTH_MAP[match2[1].toLowerCase()];
    const day = parseInt(match2[2], 10);
    const yearVal = match2[3] ? parseInt(match2[3], 10) : (explicitYear ?? currentYear);
    const start = new Date(Date.UTC(yearVal, month, day, 0, 0, 0, 0));
    const end = new Date(Date.UTC(yearVal, month, day + 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  // 3. "2026-07-23" or "2026/07/23"
  const pattern3 = /\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/;
  const match3 = q.match(pattern3);
  if (match3) {
    const yearVal = parseInt(match3[1], 10);
    const month = parseInt(match3[2], 10) - 1;
    const day = parseInt(match3[3], 10);
    const start = new Date(Date.UTC(yearVal, month, day, 0, 0, 0, 0));
    const end = new Date(Date.UTC(yearVal, month, day + 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  // 4. "23-07-2026" or "23/07/2026" or "10/31/2025"
  const pattern4 = /\b(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(20\d{2})\b/;
  const match4 = q.match(pattern4);
  if (match4) {
    const num1 = parseInt(match4[1], 10);
    const num2 = parseInt(match4[2], 10);
    const yearVal = parseInt(match4[3], 10);
    let day = num1;
    let month = num2 - 1;
    if (num2 > 12) {
      day = num2;
      month = num1 - 1;
    } else if (num1 <= 12 && num2 <= 12) {
      day = num2;
      month = num1 - 1;
    }
    const start = new Date(Date.UTC(yearVal, month, day, 0, 0, 0, 0));
    const end = new Date(Date.UTC(yearVal, month, day + 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\btoday\b/i.test(q) || /\bdaily\b/i.test(q)) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\byesterday\b/i.test(q)) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\bthis\s+week\b/i.test(q) || /\bweekly\b/i.test(q)) {
    const day = now.getUTCDay();
    const diff = now.getUTCDate() - day + (day === 0 ? -6 : 1);
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), diff, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), diff + 7, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\blast\s+week\b/i.test(q)) {
    const day = now.getUTCDay();
    const diff = now.getUTCDate() - day + (day === 0 ? -6 : 1) - 7;
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), diff, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), diff + 7, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\bthis\s+month\b/i.test(q) || /\bmonthly\b/i.test(q)) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\blast\s+month\b/i.test(q) || /\bprevious\s+month\b/i.test(q) || /\bpast\s+month\b/i.test(q)) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  // 5. Named Month query (e.g. "april", "april month", "in april", "april 2026")
  const namedMonthPattern = new RegExp(`\\b(?:in\\s+|for\\s+|during\\s+|of\\s+)?(${months})(?:\\s+month)?(?:\\s+(?:in\\s+|of\\s+)?(20\\d{2}))?\\b`, "i");
  const namedMonthMatch = q.match(namedMonthPattern);
  if (namedMonthMatch) {
    const month = MONTH_MAP[namedMonthMatch[1].toLowerCase()];
    const yearVal = namedMonthMatch[2] ? parseInt(namedMonthMatch[2], 10) : (explicitYear ?? currentYear);
    const start = new Date(Date.UTC(yearVal, month, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(yearVal, month + 1, 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\bthis\s+year\b/i.test(q)) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear() + 1, 0, 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (/\blast\s+year\b/i.test(q) || /\bprevious\s+year\b/i.test(q) || /\bpast\s+year\b/i.test(q)) {
    const start = new Date(Date.UTC(now.getUTCFullYear() - 1, 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(now.getUTCFullYear(), 0, 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  if (explicitYear) {
    const start = new Date(Date.UTC(explicitYear, 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(explicitYear + 1, 0, 1, 0, 0, 0, 0));
    return { dateStart: start.toISOString(), dateEnd: end.toISOString() };
  }

  return { dateStart: null, dateEnd: null };
}

function formatDateNote(rawQuery: string, dateStart: string | null, dateEnd: string | null, year?: number): string {
  const q = rawQuery.toLowerCase();
  if (/\btoday\b/i.test(q) || /\bdaily\b/i.test(q)) return " for today";
  if (/\byesterday\b/i.test(q)) return " for yesterday";
  if (/\bthis\s+week\b/i.test(q) || /\bweekly\b/i.test(q)) return " for this week";
  if (/\blast\s+week\b/i.test(q)) return " for last week";
  if (/\bthis\s+month\b/i.test(q) || /\bmonthly\b/i.test(q)) return " for this month";
  if (/\blast\s+month\b/i.test(q) || /\bprevious\s+month\b/i.test(q) || /\bpast\s+month\b/i.test(q)) return " for last month";
  if (/\bthis\s+year\b/i.test(q)) return " for this year";
  if (/\blast\s+year\b/i.test(q) || /\bprevious\s+year\b/i.test(q) || /\bpast\s+year\b/i.test(q)) return " for last year";

  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];

  if (dateStart && dateEnd) {
    const start = new Date(dateStart);
    const end = new Date(dateEnd);
    const diffDays = Math.round(Math.abs(end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));

    if (diffDays === 1) {
      return ` on ${start.toISOString().split('T')[0]}`;
    }

    const startDay = start.getUTCDate();
    const endDay = end.getUTCDate();
    const startMonth = start.getUTCMonth();
    const endMonth = end.getUTCMonth();
    const startYear = start.getUTCFullYear();
    const endYear = end.getUTCFullYear();

    const isFullMonth = startDay === 1 && endDay === 1 &&
      ((endMonth === (startMonth + 1) % 12 && (endYear === startYear || (startMonth === 11 && endYear === startYear + 1))));

    if (isFullMonth) {
      return ` for ${MONTH_NAMES[startMonth]} ${startYear}`;
    }

    const isFullYear = startDay === 1 && startMonth === 0 && endDay === 1 && endMonth === 0 && endYear === startYear + 1;
    if (isFullYear) {
      return ` in ${startYear}`;
    }

    return ` from ${start.toISOString().split('T')[0]} to ${end.toISOString().split('T')[0]}`;
  }

  if (year) return ` in ${year}`;
  return "";
}

/** Notion pages often lack an Owner property; fall back to creator / editor. */
function resolvePageOwner(row: NotionPageRow): {
  name: string | null;
  label: string;
} {
  if (row.owner?.trim()) {
    return { name: row.owner.trim(), label: "Owner" };
  }
  if (row.created_by?.trim()) {
    return { name: row.created_by.trim(), label: "Created by" };
  }
  if (row.last_edited_by?.trim()) {
    return { name: row.last_edited_by.trim(), label: "Last edited by" };
  }
  const fromContent = (row.content || "").match(/^Created by:\s*(.+)$/m);
  if (fromContent?.[1]?.trim()) {
    return { name: fromContent[1].trim(), label: "Created by" };
  }
  return { name: null, label: "Owner" };
}

/** Direct Notion URL lookup by page title (exact, then ranked partial). */
export async function lookupPageLinkByTitle(
  docTitle: string,
): Promise<string | null> {
  const trimmed = docTitle.trim();
  if (trimmed.length < 2) return null;

  const ranked = await lookupByTitle(trimmed, false);
  const row = ranked[0];
  if (!row) return null;
  if (!row.url) {
    return `Found **${row.title || "Untitled"}**, but no Notion URL is stored for it.`;
  }
  return `**${row.title || "Untitled"}**\n\n[Open in Notion](${row.url})`;
}

/**
 * `AND (...)` clause restricting `notion_pages.status` to the requested stage,
 * or "" when no stage was asked for.
 */
function statusFilterSql(status: ParsedQuery["status"]): string {
  const normalizedStatusSql = "regexp_replace(lower(trim(coalesce(status, ''))), '[^a-z]+', '', 'g')";
  // 'done' filter: match standard done values PLUS compound variants like
  // 'released/ done' → 'releaseddone', 'closed/done' → 'closeddone', etc.
  // Also match the raw status LIKE '%done%' to catch those compound values
  // before normalization strips the slash.
  if (status === "done") {
    return `AND (
      ${normalizedStatusSql} IN ('done', 'completed', 'complete', 'finished', 'closed', 'resolved', 'releaseddone', 'closeddone', 'completedbydeveloper')
      OR lower(trim(coalesce(status, ''))) LIKE '%done%'
      OR lower(trim(coalesce(status, ''))) LIKE '%complet%'
      OR lower(trim(coalesce(status, ''))) LIKE '%finish%'
      OR lower(trim(coalesce(status, ''))) LIKE '%closed%'
      OR lower(trim(coalesce(status, ''))) LIKE '%resolved%'
    )`;
  }
  if (status === "active") {
    return `AND (
      ${normalizedStatusSql} IN ('inprogress', 'indevelopment', 'indev', 'active', 'pending', 'ongoing', 'wip', 'testing', 'uat', 'inreview', 'qa')
      OR lower(trim(coalesce(status, ''))) LIKE '%in progress%'
      OR lower(trim(coalesce(status, ''))) LIKE '%in development%'
      OR lower(trim(coalesce(status, ''))) LIKE '%in dev%'
    )`;
  }
  return "";
}

function formatListHeader(count: number, label: string) {
  return `## ${count} result(s) — ${label}`;
}

function formatRows(
  rows: NotionPageRow[],
  formatter: (row: NotionPageRow) => string,
) {
  const visibleRows = rows.slice(0, SQL_RESULT_LIMIT);
  const renderedRows = visibleRows
    .map((row) => `- ${formatter(row)}`)
    .join("\n");
  if (rows.length <= SQL_RESULT_LIMIT) return renderedRows;
  return `${renderedRows}\n\n_Showing top ${SQL_RESULT_LIMIT}. Please narrow the question for more specific results._`;
}

const PROJECT_THEMES = [
  {
    name: "Reports and Dashboards",
    hubTitleLike: "%reports and dashboard%",
    signals: [
      /report/i,
      /dashboard/i,
      /pdf/i,
      /executive/i,
      /pagination/i,
      /widget/i,
      /key-insight/i,
    ],
  },
  {
    name: "Role-based access & platform",
    hubTitleLike: "%role based access%",
    signals: [/role/i, /\bapi\b/i, /socket/i, /routing/i, /login/i],
  },
  {
    name: "Reflection Platform",
    hubTitleLike: "%reflection%",
    signals: [
      /reflection/i,
      /facilitator/i,
      /student view/i,
      /competency/i,
      /skill analysis/i,
    ],
  },
  {
    name: "Meraki",
    hubTitleLike: "%meraki%",
    signals: [/meraki/i, /merakilearn/i],
  },
  {
    name: "Oscar",
    hubTitleLike: "%oscar%",
    signals: [/oscar/i],
  },
  {
    name: "DataPivots AI",
    hubTitleLike: "%datapivot%",
    signals: [/datapivot/i, /data pivot/i, /nagaada/i, /pivotsai/i],
  },
] as const;

function projectSearchTokens(topic: string) {
  const stop = new Set(["project", "the", "ai", "app", "platform"]);
  return topic
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !stop.has(t));
}

function rankProjectHubRow(
  row: NotionPageRow & { content?: string | null },
  tokens: string[],
) {
  const title = (row.title || "").toLowerCase();
  const content = (row.content || "").toLowerCase();
  let score = 0;

  for (const token of tokens) {
    if (title.includes(token)) score += 10;
    else if (content.includes(token)) score += 2;
  }

  if (row.owner?.trim()) score += 5;
  if (/in development|in progress|testing|scoping/i.test(row.status || ""))
    score += 4;
  if (/crisis|high/i.test(content)) score += 1;

  const contentLen = (row.content || "").length;
  if (contentLen > 1000) score += 5;
  else if (contentLen > 400) score += 2;
  else if (contentLen < 150) score -= 4;

  if (/proposal|sow|release|platform|nagaada|roadmap/i.test(title)) score += 4;
  if (/^click on|icon$|sign in screen$/i.test(title)) score -= 12;
  if (/^data insights with/i.test(title) && contentLen < 300) score -= 8;

  return score;
}

async function searchProjectPages(topic: string) {
  const tokens = projectSearchTokens(topic);
  if (!tokens.length) return [];

  const primary = `%${escapeLike(tokens[0])}%`;
  const ftsInput = tokens.join(" ");
  const rows = await query<NotionPageRow & { content: string | null }>(
    `
    SELECT id, title, url, owner, created_by, last_edited_by, doc_type, status, content
    FROM notion_pages
    WHERE
      lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
      OR fts @@ plainto_tsquery('simple', $2)
      ${tokens.length > 1 ? `OR lower(coalesce(title, '')) LIKE lower($3) ESCAPE '\\'` : ""}
    LIMIT 40
    `,
    tokens.length > 1
      ? [primary, ftsInput, `%${escapeLike(tokens[1])}%`]
      : [primary, ftsInput],
  );

  return rows
    .map((row) => ({ row, score: rankProjectHubRow(row, tokens) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.row);
}

async function buildProjectSummary(topic: string) {
  const pages = await searchProjectPages(topic);
  if (!pages.length) return null;

  const hub = pages[0];
  const hubBody = stripNotionBodyRaw(hub.content, 1200);
  const related = pages.slice(1, 12);

  const statusCounts = new Map<string, number>();
  for (const row of pages) {
    const status = row.status?.trim() || "not set";
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
  }

  const activeStatuses = [...statusCounts.entries()]
    .filter(([s]) => /in development|in progress|testing|scoping/i.test(s))
    .map(([s, n]) => `${s} (${n})`);

  const lines: string[] = [
    `## ${hub.title || topic}`,
    [
      hub.status ? `**Status:** ${hub.status}` : "",
      hub.owner ? `**Owner:** ${hub.owner}` : "",
      hub.created_by ? `**Created by:** ${hub.created_by}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
    "",
    hubBody
      ? hubBody
      : "_Main project page has limited body text in sync — see related pages below._",
    hub.url ? `\n${formatDisplayLink("Open main page in Notion", hub.url)}` : "",
    "",
    `**Scope (${pages.length} related pages in Notion):**`,
    activeStatuses.length
      ? `Active work: ${activeStatuses.join(", ")}`
      : `_Statuses: ${[...statusCounts.entries()]
          .slice(0, 6)
          .map(([s, n]) => `${s} (${n})`)
          .join(", ")}_`,
    "",
    "**Key related pages:**",
  ];

  for (const row of related) {
    const meta = [
      row.status ? `status: ${row.status}` : "",
      row.owner ? `owner: ${row.owner}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(
      `- **${formatDisplayLink(row.title || "Untitled", row.url)}**${meta ? ` — ${meta}` : ""}`,
    );
  }

  if (pages.length > 13) {
    lines.push("", `_+${pages.length - 13} more related pages in Notion._`);
  }

  return lines.filter((line) => line !== "").join("\n");
}

function wantsProjectNameAnswer(raw: string) {
  return /\b(?:which|what|all)\b[\s\S]*\bprojects?\b/i.test(raw);
}

function asksForProjectsOnly(raw: string) {
  return /\bprojects?\b/i.test(raw) && !/\btasks?\b/i.test(raw);
}

function asksForTasksOnly(raw: string) {
  return /\btasks?\b/i.test(raw);
}

/** Person named on a project team roster or billing line in page body (not only Owner field). */
function personOnProjectTeam(
  content: string | null | undefined,
  person: string,
) {
  if (!content?.trim()) return false;
  const norm = person.toLowerCase().trim();
  const text = content.toLowerCase();
  const firstName =
    norm.split(/\s+/)[0]?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") ?? norm;
  if (!firstName) return false;
  // Roster pages may use a first name while the directory stores a surname or
  // initial. Require a whole-word match plus a roster/role marker below.
  if (!text.includes(norm) && !new RegExp(`\\b${firstName}\\b`, "i").test(text)) return false;

  if (new RegExp(`\\bdevs?\\b[\\s\\S]{0,500}${firstName}`, "i").test(content))
    return true;
  if (new RegExp(`\\bteam\\b[\\s\\S]{0,400}${firstName}`, "i").test(content))
    return true;
  if (new RegExp(`\\b(?:owner|assignee|captain|lead|project manager)\\s*:\\s*[^\\n]*${firstName}`, "i").test(content))
    return true;
  if (
    new RegExp(
      `${firstName}[\\s\\S]{0,60}(?:per month|billable|rs\\s|\\d+,?\\d{3})`,
      "i",
    ).test(content)
  )
    return true;
  if (new RegExp(`\\bassignee:\\s*[^\\n]*${firstName}`, "i").test(content))
    return true;
  if (new RegExp(`\\bcaptain:\\s*[^\\n]*${firstName}`, "i").test(content))
    return true;
  return false;
}

function inferProjectThemeForPage(row: {
  title?: string | null;
  content?: string | null;
}) {
  const title = (row.title ?? "").toLowerCase();
  const contentHead = (row.content ?? "").slice(0, 1200).toLowerCase();

  if (/datapivot|nagaada|data pivot|pivotsai/.test(title))
    return "DataPivots AI";
  if (
    /product roadmap|roadmap.*execution/.test(title) &&
    /datapivot|nagaada/.test(contentHead)
  ) {
    return "DataPivots AI";
  }
  if (/reports and dashboard|release 2\.1/.test(title))
    return "Reports and Dashboards";
  if (/meraki/.test(title)) return "Meraki";
  if (/oscar/.test(title)) return "Oscar";
  if (/reflection platform|^reflection$/i.test(title))
    return "Reflection Platform";

  return inferProjectTheme([row]);
}

async function findProjectRosterThemes(person: string) {
  const out: Array<{ theme: string; hubTitle: string; hubUrl: string | null }> = [];
  const seen = new Set<string>();

  const { personTerm, personName } = buildPersonMatchParams(person);
  const rows = await query<{
    title: string | null;
    url: string | null;
    content: string | null;
    doc_type: string | null;
  }>(
    `
    SELECT title, url, content, doc_type
    FROM notion_pages
    WHERE
      ${personColumnMatchSql("content", 1, 2)}
    ORDER BY
      CASE WHEN lower(coalesce(doc_type, '')) ~ '(project|initiative|program|hub)' THEN 0 ELSE 1 END,
      title ASC
    LIMIT 1000
    `,
    [personTerm, personName],
  );

  for (const row of rows) {
    const title = row.title?.trim();
    const isProjectDocument = /\b(project|initiative|program|hub)\b/i.test(row.doc_type ?? "");
    const hasProjectOverview = /\b(project|initiative)\s+(overview|objective|team|description|scope)\b/i.test(row.content ?? "");
    const targetFirstName = personDedupeKey(person).split(" ")[0];
    const hasRosterMember = extractPeopleFromContent(row.content).some(({ name, role }) => {
      const memberKey = personDedupeKey(name);
      return /team roster|owner|assignee|captain|lead|pm/i.test(role)
        && (memberKey === personDedupeKey(person) || memberKey.split(" ")[0] === targetFirstName);
    });
    const personAssociated = hasRosterMember || personOnProjectTeam(row.content, person);
    const inferredTheme = inferProjectThemeForPage(row);
    const isNamedProjectHub = inferredTheme && title?.toLowerCase() === inferredTheme.toLowerCase();
    const isPersonPage = title && normalizePersonNameForMatch(title) === normalizePersonNameForMatch(person);
    const isTaskLikeTitle = /\b(task|bug|fix|implement|update|add|remove|should|width|pagination|rendering|testing)\b/i.test(title ?? "")
      && !/\b(chatbot|project|platform|initiative|program)\b/i.test(title ?? "");
    const hasProjectTeamEvidence = hasRosterMember && !isTaskLikeTitle;
    if (!personAssociated || isPersonPage || isTaskLikeTitle || (!isProjectDocument && !hasProjectOverview && !hasProjectTeamEvidence && !isNamedProjectHub)) continue;
    // If the page is explicitly typed or written as a project hub, preserve
    // its own name so projects outside the built-in theme list are included.
    const theme = inferredTheme ?? title ?? null;
    if (!theme || seen.has(theme)) continue;
    seen.add(theme);
    out.push({
      theme,
      hubTitle: row.title || theme,
      hubUrl: row.url,
    });
  }
  return out;
}

async function formatAssignedProjectsAnswer(
  person: string,
  rows: NotionPageRow[],
  yearNote: string,
) {
  type ThemeEntry = {
    tasks: NotionPageRow[];
    rosterHub?: { title: string | null; url: string | null };
  };
  const byTheme = new Map<string, ThemeEntry>();

  for (const row of rows) {
    // Assignment matches are often individual task pages or the person's own
    // profile. Only group them when their content/title identifies a known
    // project area; a page title alone is not evidence that it is a project.
    const theme = inferProjectThemeForPage(row);
    if (!theme) continue;
    const entry = byTheme.get(theme) ?? { tasks: [] };
    if (!entry.tasks.some((t) => t.id === row.id)) {
      entry.tasks.push(row);
    }
    byTheme.set(theme, entry);
  }

  for (const roster of await findProjectRosterThemes(person)) {
    const entry = byTheme.get(roster.theme) ?? { tasks: [] };
    if (!entry.rosterHub) {
      entry.rosterHub = { title: roster.hubTitle, url: roster.hubUrl };
    }
    byTheme.set(roster.theme, entry);
  }

  const themes = [...byTheme.entries()]
    .sort((a, b) => {
      const score = (e: ThemeEntry) =>
        e.tasks.length +
        (e.rosterHub ? 3 : 0) +
        e.tasks.filter((r) => isActiveStatus(r.status)).length;
      return score(b[1]) - score(a[1]);
    })
    .map(([name]) => name);

  const displayPerson = person
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");

  const lines: string[] = [];
  lines.push(`## Projects — **${displayPerson}**${yearNote}`, "");

  if (!themes.length) {
    return (
      `No **projects** found for **${displayPerson}**${yearNote} in synced Notion.\n\n` +
      `_Try **Sync changes** if assignments were updated recently._`
    );
  }

  for (const theme of themes) {
    const entry = byTheme.get(theme)!;
    lines.push(`- **${theme}**`);

    const hub = entry.rosterHub;
    if (hub) {
      lines.push(`  - Project page: ${formatDisplayLink(hub.title || theme, hub.url)}`);
    }
  }

  return lines.join("\n");
}

function wantsAllProjectsList(raw: string) {
  return /\ball\s+(?:the\s+)?projects?\b/i.test(raw);
}

function isHistoricalWorkQuery(raw: string) {
  return (
    /\b(?:worked|has worked|have worked)\b/i.test(raw) &&
    !/\b(?:is\s+)?working\s+on\b/i.test(raw)
  );
}



function isBlockerStatus(status: string | null | undefined) {
  const s = (status ?? "").trim().toLowerCase();
  if (!s || s === "not set") return false;
  return /block/.test(s) || ["on hold", "waiting", "stuck"].includes(s);
}

function formatBlockerListAnswer(rows: NotionPageRow[], scopeLabel?: string) {
  const blocked = rows.filter((row) => /block/i.test(row.status ?? ""));
  const onHold = rows.filter(
    (row) =>
      isBlockerStatus(row.status) &&
      !/block/i.test(row.status ?? "") &&
      /hold|waiting|stuck/i.test(row.status ?? ""),
  );

  const scopeNote = scopeLabel
    ? isWorkspaceScope(scopeLabel)
      ? "_Across all synced Navgurukul Notion pages (workspace-wide)._"
      : `_Filtered by **${scopeLabel}** in title or content._`
    : "_Across all synced Notion pages._";

  const lines: string[] = [
    `## Blockers — ${rows.length} item(s)${scopeLabel && !isWorkspaceScope(scopeLabel) ? ` (${scopeLabel})` : ""}`,
    "",
    scopeNote,
    "",
  ];

  const renderSection = (label: string, sectionRows: NotionPageRow[]) => {
    if (!sectionRows.length) return;
    lines.push(`**${label} (${sectionRows.length})**`, "");
    for (const row of sectionRows) {
      const theme = inferProjectThemeForPage(row);
      lines.push(
        `- ${formatDetailedListItem(row, theme ? [theme] : undefined)}`,
      );
    }
    lines.push("");
  };

  renderSection("Blocked", blocked);
  renderSection("On hold / waiting", onHold);

  const other = rows.filter(
    (row) => !blocked.includes(row) && !onHold.includes(row),
  );
  if (other.length) {
    renderSection("Other flagged items", other);
  }

  lines.push(
    `_Only pages with **Blocked** / **On Hold** status in Notion are listed (not checklist text that mentions “blocker”)._`,
  );

  return lines.join("\n");
}

function inferProjectTheme(
  rows: Array<{ title?: string | null; content?: string | null }>,
) {
  const titleText = rows
    .map((row) => row.title ?? "")
    .join(" ")
    .toLowerCase();
  const combined = rows
    .map((row) => `${row.title ?? ""} ${(row.content ?? "").slice(0, 400)}`)
    .join(" ")
    .toLowerCase();

  let best: { name: string; score: number } | null = null;
  for (const theme of PROJECT_THEMES) {
    let score = theme.signals.reduce(
      (n, pattern) => n + (pattern.test(combined) ? 1 : 0),
      0,
    );
    const titleHits = theme.signals.reduce(
      (n, pattern) => n + (pattern.test(titleText) ? 1 : 0),
      0,
    );
    if (titleHits) score += titleHits;
    const minScore =
      theme.name === "DataPivots AI" &&
      /datapivot|nagaada|data pivot|pivotsai/.test(titleText)
        ? 1
        : 2;
    if (score >= minScore && (!best || score > best.score))
      best = { name: theme.name, score };
  }
  return best?.name ?? null;
}

async function buildComparePages(titleA: string, titleB: string) {
  const rowsA = await lookupByTitle(titleA, true);
  const rowsB = await lookupByTitle(titleB, true);

  if (!rowsA.length && !rowsB.length) {
    return pageNotSyncedMessage(`${titleA} / ${titleB}`);
  }

  return formatCompareAnswer(
    titleA,
    titleB,
    rowsA[0] ?? null,
    rowsB[0] ?? null,
  );
}

async function buildRisksAnswer(topic: string) {
  const tokens = topic
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter(
      (t) => t.length >= 3 && !["mobile", "app", "main", "the"].includes(t),
    );
  const primary = tokens[0] || topic;
  const term = `%${escapeLike(primary)}%`;

  const rows = await query<NotionPageRow & { content: string | null }>(
    `
    SELECT id, title, url, owner, status, content
    FROM notion_pages
    WHERE
      (
        lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
        OR lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\'
      )
      AND (
        lower(coalesce(content, '')) ~ '(risk|risks|concern|challenge|limitation|mitigation|blocker|dependency)'
        OR lower(coalesce(title, '')) ~ '(risk|risks|concern|challenge)'
      )
    ORDER BY
      CASE WHEN lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\' THEN 0 ELSE 1 END,
      length(coalesce(content, '')) DESC
    LIMIT ${SQL_RESULT_LIMIT}
    `,
    [term],
  );

  if (!rows.length) {
    const fallback = await lookupByTitle(topic, true);
    if (fallback.length) {
      const hub = fallback[0];
      const body = stripNotionBodyRaw(hub.content, 1500);
      const riskLines = (body || "")
        .split(/\n/)
        .filter((line) =>
          /risk|concern|challenge|limitation|mitigation|blocker/i.test(line),
        )
        .slice(0, 12);
      if (riskLines.length) {
        return [
          `## Risks / concerns — **${hub.title || topic}**`,
          "",
          riskLines.map((l) => `- ${l.trim()}`).join("\n"),
          hub.url ? `\n${formatDisplayLink("Open in Notion", hub.url)}` : "",
        ].join("\n");
      }
    }
    return null;
  }

  const lines: string[] = [
    `## Risks / concerns mentioned for **${topic}**`,
    "",
    `_${rows.length} synced page(s) mention risks or concerns._`,
    "",
  ];

  for (const row of rows.slice(0, 8)) {
    const snippet = compactSnippet(row.content, 500);
    const riskSnippet = snippet
      .split(/(?<=[.!?])\s+/)
      .filter((s) =>
        /risk|concern|challenge|limitation|mitigation|blocker/i.test(s),
      )
      .slice(0, 2)
      .join(" ");
    lines.push(
      `- **${formatDisplayLink(row.title || "Untitled", row.url)}**${row.status ? ` — ${row.status}` : ""}${riskSnippet ? `\n  ${riskSnippet}` : snippet ? `\n  ${snippet}` : ""}`,
    );
  }

  return lines.join("\n");
}

async function buildOnboardingTasksAnswer() {
  const rows = await query<NotionPageRow & { content: string | null }>(
    `
    SELECT id, title, url, owner, status, content
    FROM notion_pages
    WHERE
      lower(coalesce(title, '')) LIKE '%onboarding%task%'
      OR lower(coalesce(title, '')) = lower('employee onboarding hub')
      OR (
        lower(coalesce(title, '')) LIKE '%employee onboarding%'
        AND lower(coalesce(content, '')) LIKE '%onboarding tasks%'
      )
    ORDER BY
      CASE WHEN lower(coalesce(title, '')) LIKE '%onboarding%task%' THEN 0 ELSE 1 END,
      title ASC
    LIMIT ${SQL_RESULT_LIMIT}
    `,
  );

  const hub =
    rows.find((r) => /employee onboarding hub/i.test(r.title || "")) ??
    (await lookupByTitle("Employee Onboarding Hub", true))[0];

  const taskPages = rows.filter((r) => /onboarding task/i.test(r.title || ""));

  const checklistFromHub = hub
    ? (stripNotionBodyRaw(hub.content, 2000) || "")
        .split(/\n/)
        .filter(
          (line) =>
            /^[-*•\d]/.test(line.trim()) ||
            /task|training|document|intro|submit/i.test(line),
        )
        .slice(0, 20)
    : [];

  const lines: string[] = [
    "## Onboarding tasks for new hires",
    "",
    "_From synced **Employee Onboarding Hub** and related Notion pages._",
    "",
    "**Standard flow:**",
    "1. PnC adds the new hire to the **Onboarding Tracker**",
    "2. Tasks are created from the standard checklist",
    "3. New hire completes training, document submissions, and team intros",
    "4. Progress rolls up in the Onboarding Tracker; manager is notified when complete",
    "",
  ];

  if (checklistFromHub.length) {
    lines.push("**Checklist items from hub:**");
    for (const line of checklistFromHub.slice(0, 14)) {
      lines.push(`- ${line.replace(/^[-*•\d.]+\s*/, "").trim()}`);
    }
    lines.push("");
  }

  if (taskPages.length) {
    lines.push(`**${taskPages.length} task page(s) in Notion:**`);
    for (const row of taskPages.slice(0, 12)) {
      lines.push(
        `- **${formatDisplayLink(row.title || "Untitled", row.url)}**${row.status ? ` — ${row.status}` : ""}`,
      );
    }
  } else if (hub) {
    lines.push(
      `**Hub:** ${formatDisplayLink(hub.title || "Employee Onboarding Hub", hub.url)}`,
    );
    lines.push(
      "",
      "_Open the hub for **Onboarding Tasks** and **Onboarding Tracker** databases._",
    );
  } else {
    return null;
  }

  if (hub?.url) {
    lines.push(
      "",
      formatDisplayLink("Open Employee Onboarding Hub in Notion", hub.url),
    );
  }

  return lines.join("\n");
}

function collectProjectThemes(
  rows: Array<{ title?: string | null; content?: string | null }>,
) {
  const scores = new Map<string, number>();
  for (const row of rows) {
    const theme = inferProjectThemeForPage(row) ?? inferProjectTheme([row]);
    if (!theme) continue;
    scores.set(theme, (scores.get(theme) ?? 0) + 1);
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);
}

async function lookupProjectHubPage(themeName: string) {
  const theme = PROJECT_THEMES.find((t) => t.name === themeName);
  if (!theme) return null;
  const rows = await query<{ title: string | null; url: string | null }>(
    `
    SELECT title, url
    FROM notion_pages
    WHERE lower(coalesce(title, '')) LIKE $1
      AND length(coalesce(title, '')) > 10
      AND length(coalesce(title, '')) < 80
      AND lower(coalesce(title, '')) NOT LIKE '%creation%'
      AND lower(coalesce(title, '')) NOT LIKE '%widget%'
      AND lower(coalesce(title, '')) NOT LIKE '%pagination%'
      AND lower(coalesce(title, '')) NOT LIKE '%routing (fe)%'
      AND lower(coalesce(title, '')) NOT LIKE '%induction%'
      AND lower(coalesce(title, '')) NOT LIKE '%capstone%'
      AND lower(coalesce(title, '')) NOT LIKE '%metacognition%'
    ORDER BY
      CASE WHEN lower(trim(title)) = lower(trim($2)) THEN 0
           WHEN lower(title) LIKE '%nagaada%' OR lower(title) LIKE '%datapivot%' THEN 1
           WHEN lower(title) LIKE '%release%' OR lower(title) LIKE '%roadmap%' THEN 2
           WHEN lower(title) LIKE '%reports and dashboard%' THEN 2
           WHEN lower(title) LIKE '%role based access%' THEN 3
           ELSE 4 END,
      length(title) ASC
    LIMIT 1
    `,
    [theme.hubTitleLike, themeName],
  );
  return rows[0] ?? null;
}

function formatActivityRowLine(
  row: NotionPageRow & {
    notion_edited_at?: string | null;
    activity_role?: string | null;
  },
) {
  const meta = [
    row.activity_role ? `role: ${row.activity_role}` : "",
    row.owner ? `owner: ${row.owner}` : "",
    row.status ? `status: ${row.status}` : "",
    row.notion_edited_at
      ? `last edited: ${new Date(row.notion_edited_at).toLocaleDateString()}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return `**${formatDisplayLink(row.title || "Untitled", row.url)}** — ${meta}`;
}

async function lookupProjectStatusPages(topic: string) {
  const ranked = await searchProjectPages(topic);
  const scoped = filterPagesForProjectTopic(topic, ranked);
  if (scoped.length) return scoped.slice(0, SQL_RESULT_LIMIT);

  const token = primaryTopicToken(topic);
  const term = `%${escapeLike(token)}%`;
  const fallback = await query<NotionPageRow & { content: string | null }>(
    `
    SELECT id, title, url, owner, created_by, last_edited_by, doc_type, status, content
    FROM notion_pages
    WHERE lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
    ORDER BY length(coalesce(title, '')) ASC, title ASC
    LIMIT 40
    `,
    [term],
  );
  const filtered = filterPagesForProjectTopic(topic, fallback);
  return filtered.slice(0, SQL_RESULT_LIMIT);
}

const TITLE_STOP_WORDS = new Set([
  "for",
  "the",
  "and",
  "with",
  "from",
  "about",
  "page",
  "doc",
  "document",
  "proposal",
]);

function titleMatchScore(rowTitle: string, queryTitle: string) {
  const row = (rowTitle || "").toLowerCase().trim();
  const query = queryTitle.toLowerCase().trim();
  if (!row || !query) return 0;
  if (row === query) return 1000;
  if (row.includes(query)) return 800 + query.length;
  if (query.includes(row) && row.length >= 12) return 600 + row.length;

  const tokens = query
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !TITLE_STOP_WORDS.has(t));

  if (!tokens.length) return 0;

  let matched = 0;
  for (const token of tokens) {
    if (row.includes(token)) matched += 1;
  }

  const required =
    tokens.length <= 2
      ? tokens.length
      : Math.max(2, Math.ceil(tokens.length * 0.5));
  if (matched < required) return matched * 10;
  return 200 + matched * 80 + Math.min(row.length, query.length);
}

function pageNotSyncedMessage(docTitle: string) {
  return (
    `I couldn't find **${docTitle}** in the synced Notion database.\n\n` +
    `Use **Sync changes** in the sidebar (or a full sync if the page is new), then ask again with the full page title.`
  );
}

function projectTopicTokens(topic: string) {
  return topic
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(
      (t) => t.length >= 4 && !["project", "completion", "the"].includes(t),
    );
}

function extractCharterSection(content: string, tokens: string[]) {
  if (!tokens.length) return null;
  const pattern = tokens
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const re = new RegExp(
    `##\\s*\\d*\\.?\\s*[^\\n]*(?:${pattern})[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s+\\d|$)`,
    "i",
  );
  return content.match(re)?.[1]?.trim() ?? null;
}

function extractTimelineBullets(text: string, max = 8) {
  const bullets: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (/^[-*•]\s+/.test(trimmed) && trimmed.length > 8) {
      bullets.push(trimmed.replace(/^[-*•]\s+/, ""));
    }
    if (bullets.length >= max) break;
  }
  return bullets;
}

function extractDateMentions(text: string) {
  const found = new Set<string>();
  const patterns = [
    /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+20\d{2}\b/gi,
    /\b(?:may|june)\s+and\s+(?:may|june)\s+20\d{2}\b/gi,
    /\bby\s+(?:may|june|q[1-4]|[a-z]+)\s+(?:end|20\d{2})\b/gi,
    /\b(?:due|deadline|target|launch|release|completion|eta)\s*(?:date)?\s*[:\-]\s*[^\n]+/gi,
    /\b20\d{2}-\d{2}-\d{2}\b/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const line = match[0].trim();
      if (line.length > 4 && line.length < 120) found.add(line);
    }
  }
  return [...found].slice(0, 8);
}

function partitionDateMentions(mentions: string[]) {
  const currentYear = new Date().getFullYear();
  const current: string[] = [];
  const older: string[] = [];

  for (const mention of mentions) {
    const yearMatch = mention.match(/\b(20\d{2})\b/);
    if (!yearMatch) {
      current.push(mention);
      continue;
    }
    const year = Number.parseInt(yearMatch[1], 10);
    if (year >= currentYear) current.push(mention);
    else older.push(mention);
  }

  return { current, older };
}

async function findRelatedProjectPages(topic: string) {
  const tokens = projectTopicTokens(topic);
  const primary = tokens[0] ?? topic.split(/\s+/)[0] ?? topic;
  if (primary.length < 3) return [];

  const term = `%${escapeLike(primary)}%`;
  return query<NotionPageRow & { content: string | null }>(
    `
    SELECT id, title, url, owner, doc_type, status, content
    FROM notion_pages
    WHERE
      lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
      OR lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\'
    ORDER BY
      CASE WHEN lower(trim(coalesce(title, ''))) = lower(trim($2)) THEN 0
           WHEN lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\' THEN 1
           ELSE 2 END,
      CASE WHEN lower(coalesce(title, '')) LIKE '%charter%' THEN 0
           WHEN lower(coalesce(title, '')) LIKE '%roadmap%' THEN 1
           WHEN lower(coalesce(title, '')) LIKE '%mvp%' THEN 2
           ELSE 3 END,
      length(coalesce(content, '')) DESC
    LIMIT 15
    `,
    [term, topic],
  );
}

/** True when SQL ETA answer has no roadmap/dates — chat pipeline should try RAG. */
export function isWeakProjectEtaAnswer(answer: string) {
  return (
    /No explicit completion date/i.test(answer) &&
    !/Product Charter|roadmap|Play Store|Stabilise|May|June|20\d{2}/i.test(
      answer,
    )
  );
}

async function buildProjectEtaAnswer(topic: string): Promise<string | null> {
  const hubRows = await lookupByTitle(topic, true);
  const related = await findRelatedProjectPages(topic);
  const tokens = projectTopicTokens(topic);
  const seen = new Set<string>();
  const pages: Array<NotionPageRow & { content?: string | null }> = [];

  for (const row of [...hubRows, ...related]) {
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    pages.push(row);
  }

  if (!pages.length) return null;

  const hub =
    pages.find(
      (row) =>
        (row.title ?? "").trim().toLowerCase() === topic.trim().toLowerCase(),
    ) ?? pages[0];

  const charterPage =
    pages.find((row) => /product charter|roadmap/i.test(row.title ?? "")) ??
    null;
  const charterSection =
    (charterPage?.content
      ? extractCharterSection(charterPage.content, tokens)
      : null) ??
    pages
      .map((row) => extractCharterSection(row.content ?? "", tokens))
      .find(Boolean);

  const roadmapBullets = charterSection
    ? extractTimelineBullets(charterSection)
    : pages
        .flatMap((row) =>
          extractTimelineBullets(stripNotionBodyRaw(row.content, 600), 4),
        )
        .slice(0, 6);

  const dateMentions = [
    ...new Set(
      pages.flatMap((row) =>
        extractDateMentions(
          `${row.title ?? ""}\n${stripNotionBodyRaw(row.content, 2000)}`,
        ),
      ),
    ),
  ];

  const mvpPages = pages
    .filter((row) => /mvp|release|version|\d+\.\d+/i.test(row.title ?? ""))
    .slice(0, 5);

  const lines: string[] = [
    `## ETA — **${topic}**`,
    "",
    hub
      ? `**Hub:** ${formatDisplayLink(hub.title || topic, hub.url)} · **${hub.status || "not set"}**${hub.owner ? ` · ${hub.owner}` : ""}`
      : "",
  ];

  if (charterSection && roadmapBullets.length) {
    lines.push(
      "",
      "**Planned milestones** (from synced roadmap / Product Charter):",
      ...roadmapBullets.map((b) => `- ${b}`),
    );
  }

  if (dateMentions.length) {
    const { current, older } = partitionDateMentions(dateMentions);
    if (current.length) {
      lines.push(
        "",
        "**Dates / targets (current / near-term):**",
        ...current.map((d) => `- ${d}`),
      );
    }
    if (older.length) {
      lines.push(
        "",
        "**Older mentions (may be outdated):**",
        ...older.map((d) => `- ${d}`),
      );
    }
    if (!current.length && older.length) {
      lines.push(
        "",
        "_Only older dates found in sync — confirm the latest roadmap in Notion before relying on these._",
      );
    }
  }

  if (mvpPages.length) {
    lines.push("", "**Version / release pages:**");
    for (const row of mvpPages) {
      lines.push(
        `- ${formatDisplayLink(row.title || "Untitled", row.url)} — **${row.status || "not set"}**`,
      );
    }
  }

  const hasSubstance =
    charterSection || dateMentions.length > 0 || roadmapBullets.length > 0;
  if (!hasSubstance) {
    const body = stripNotionBodyRaw(hub?.content, 500);
    if (body) {
      lines.push("", "**Page content:**", body);
    }
    lines.push(
      "",
      "_No fixed calendar ETA in synced Notion — only status on the hub page. Check project tracker databases in Notion for due dates._",
    );
    return isWeakProjectEtaAnswer(lines.join("\n")) ? null : lines.join("\n");
  }

  lines.push(
    "",
    dateMentions.length
      ? "_Use the dates above as the best ETA signals from synced Notion._"
      : "_No single due-date field — milestones above are the completion plan from synced Notion._",
  );

  const relatedLinks = pages
    .filter((row) => row.id !== hub?.id)
    .slice(0, 4)
    .map((row) => formatDisplayLink(row.title || "Untitled", row.url));

  if (relatedLinks.length) {
    lines.push("", `**Related pages:** ${relatedLinks.join(", ")}`);
  }

  return lines.filter((line) => line !== "").join("\n");
}

function stripTitleEmoji(title: string) {
  return title
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function lookupByTitle(title: string, includeContent = false) {
  const strippedTitle = stripTitleEmoji(title);
  const lookupTitles = [
    ...new Set([title, strippedTitle].filter((t) => t.length > 0)),
  ];
  const term = `%${escapeLike(strippedTitle || title)}%`;
  const columns = includeContent
    ? "id, title, url, owner, created_by, last_edited_by, doc_type, status, content"
    : "id, title, url, owner, created_by, last_edited_by, doc_type, status";



  for (const lookupTitle of lookupTitles) {
    const exact = await query<NotionPageRow>(
      `
      SELECT ${columns}
      FROM notion_pages
      WHERE lower(trim(coalesce(title, ''))) = lower(trim($1))
      LIMIT 3
      `,
      [lookupTitle],
    );
    if (exact.length === 1) return exact;
  }

  const candidates = await query<NotionPageRow>(
    `
    SELECT ${columns}
    FROM notion_pages
    WHERE
          lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
      OR fts @@ plainto_tsquery('simple', $2)
    LIMIT ${SQL_RESULT_LIMIT}
    `,
    [term, title],
  );

  if (!candidates.length) return [];

  const ranked = candidates
    .map((row) => ({ row, score: titleMatchScore(row.title || "", title) }))
    .filter((item) => item.score >= 200)
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) return [];
  if (ranked[0].score >= 800) return [ranked[0].row];
  return ranked.map((item) => item.row);
}

import { sqlMetadataCache } from "@/lib/chat/cache";

export async function handleMetadataQuery(
  parsed: ParsedQuery,
): Promise<string | null> {
  const cacheKey = JSON.stringify({
    kind: parsed.kind,
    personName: parsed.personName,
    docTitle: parsed.docTitle,
    status: parsed.status,
    compareTitleB: parsed.compareTitleB,
    year: parsed.year,
    dateRange: parsed.dateRange,
  });
  const cached = sqlMetadataCache.get(cacheKey);
  if (cached !== undefined) {
    if (process.env.NODE_ENV !== "production") {
      console.log("[sqlMetadataCache] hit for key:", cacheKey);
    }
    return cached === "__NULL__" ? null : cached;
  }

  const result = await handleMetadataQueryInner(parsed);
  sqlMetadataCache.set(cacheKey, result === null ? "__NULL__" : result);
  return result;
}

async function handlePeopleList(): Promise<string> {
  const dir = await getPeopleDirectory();
  if (dir.length === 0) {
    return "No team members found in the synced Notion data.";
  }
  const list = dir.map((p) => `- **${p.name}**`).join("\n");
  return `## Team Members (${dir.length})\n\nHere are all team members found in the synced Notion data:\n${list}\n\n*Note: This list represents all members who own, create, or edit tasks and pages in the synced Notion workspace (including program managers, People & Culture/HR, and other coordinators in addition to developers).*`;
}

/**
 * Shared by handleProjectMostDevs and handleProjectMemberBreakdown — both
 * need the same "distinct people per project theme" grouping, just
 * presented differently (single winner + top 10, vs a full table).
 */
async function collectProjectMemberCounts(): Promise<
  Array<{ title: string; dev_count: number; members: string[] }>
> {
  const rows = await query<{
    id: string;
    title: string | null;
    owner: string | null;
    created_by: string | null;
    last_edited_by: string | null;
    content: string | null;
  }>(`
    SELECT id, title, owner, created_by, last_edited_by, content
    FROM notion_pages
  `);

  const byTheme = new Map<string, Set<string>>();

  for (const row of rows) {
    const theme = inferProjectThemeForPage(row);
    if (!theme) continue;

    const members = byTheme.get(theme) ?? new Set<string>();
    for (const name of splitPersonField(row.owner)) members.add(personDedupeKey(name));
    for (const name of splitPersonField(row.created_by)) members.add(personDedupeKey(name));
    for (const name of splitPersonField(row.last_edited_by)) members.add(personDedupeKey(name));
    for (const { name } of extractPeopleFromContent(row.content)) members.add(personDedupeKey(name));
    byTheme.set(theme, members);
  }

  return [...byTheme.entries()]
    .map(([title, members]) => ({ title, dev_count: members.size, members: [...members] }))
    .filter((p) => p.dev_count > 0)
    .sort((a, b) => b.dev_count - a.dev_count);
}

async function handleProjectMostDevs(): Promise<string> {
  const ranked = await collectProjectMemberCounts();

  if (!ranked.length) {
    return "No projects with identifiable team members found in synced Notion data.";
  }

  const topProject = ranked[0];
  const list = ranked
    .slice(0, 10)
    .map((p) => `- **${p.title}** — ${p.dev_count} developer(s)`)
    .join("\n");

  return `## Project with Most Developers\n\n**${topProject.title}** has the highest recorded number of developers/assignees (${topProject.dev_count}).\n\n### Top Projects by Developer Count:\n${list}`;
}

/**
 * FIX: "project_member_breakdown" was a QueryKind that rules.ts's
 * memberBreakdownPatterns regex produced with parserConfidence: 0.90 — high
 * enough to skip LLM re-classification entirely — but handleMetadataQueryInner
 * had no case for it, so every one of these questions silently fell through
 * to `return null` and dropped to RAG, which can't compute per-project
 * counts. This closes that dead end using the same grouping
 * (collectProjectMemberCounts) as handleProjectMostDevs, just presented as a
 * full table instead of a single winner.
 */
async function handleProjectMemberBreakdown(): Promise<string> {
  const ranked = await collectProjectMemberCounts();

  if (!ranked.length) {
    return "No projects with identifiable team members found in synced Notion data.";
  }

  const tableHeader = [
    "| Project | Members |",
    "| :--- | :---: |",
  ];
  const tableRows = ranked.map((p) => `| **${p.title}** | ${p.dev_count} |`);
  const tableMarkdown = [...tableHeader, ...tableRows].join("\n");

  return `## Project member breakdown\n\n${tableMarkdown}\n\n_Counts distinct people found as owner, creator, last editor, or in team-roster/assignee text on synced pages, grouped by inferred project area._`;
}

async function handleProjectList(): Promise<string> {
  const ranked = await collectProjectMemberCounts();

  const additionalRows = await query<{ title: string | null; url: string | null }>(`
    SELECT DISTINCT title, url
    FROM notion_pages
    WHERE lower(coalesce(doc_type, '')) LIKE '%project%'
       OR lower(coalesce(title, '')) LIKE '% project'
       OR lower(coalesce(title, '')) LIKE '% hub'
    ORDER BY title
  `);

  const seen = new Set(ranked.map((p) => p.title.toLowerCase()));
  const extraList: string[] = [];

  for (const r of additionalRows) {
    if (!r.title) continue;
    const norm = r.title.trim().toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      const formattedTitle = r.url ? `[**${r.title.trim()}**](${r.url})` : `**${r.title.trim()}**`;
      extraList.push(`- ${formattedTitle}`);
    }
  }

  if (!ranked.length && !extraList.length) {
    return "No projects found in the synced Notion data.";
  }

  const mainList = ranked
    .map((p) => `- **${p.title}** (${p.dev_count} contributor${p.dev_count === 1 ? "" : "s"})`)
    .join("\n");

  let result = `## Projects in NavGurukul (${ranked.length + extraList.length})\n\nHere are all the main projects found in the synced Notion data:\n\n${mainList}`;

  if (extraList.length > 0) {
    result += `\n\n### Additional Project Hubs & Pages:\n${extraList.join("\n")}`;
  }

  result += `\n\n*Note: This list represents all active project areas and project pages in the synced Notion workspace.*`;
  return result;
}

async function handleWorkspaceStatusList(status: NonNullable<ParsedQuery["status"]>): Promise<string> {
  const statusSql = statusFilterSql(status);
  const [countRow] = await query<{ total: string }>(
    `SELECT count(*)::text AS total FROM notion_pages WHERE title IS NOT NULL ${statusSql}`,
  );
  const total = Number(countRow?.total ?? 0);
  const label = status === "done" ? "Done" : "In Progress";

  if (!total) {
    return `No tasks with status **${label}** found in synced Notion.`;
  }

  const rows = await query<NotionPageRow & { notion_edited_at?: string | null }>(
    `
    SELECT id, title, url, owner, created_by, last_edited_by, doc_type, parent_database_title, status, notion_edited_at::text
    FROM notion_pages
    WHERE title IS NOT NULL
      ${statusSql}
    ORDER BY notion_edited_at DESC NULLS LAST, title ASC
    LIMIT ${SQL_RESULT_LIMIT}
    `,
  );

  const shown = Math.min(rows.length, SQL_RESULT_LIMIT);
  const header =
    total > shown
      ? `## ${total} task(s) with status ${label} — ${shown} most recently edited`
      : formatListHeader(total, `task(s) with status ${label}`);

  const list = rows
    .map((row) => {
      const edited = row.notion_edited_at ? String(row.notion_edited_at).slice(0, 10) : "";
      return `- ${formatCompactListItem(row, [edited ? `edited: ${edited}` : ""].filter(Boolean))}`;
    })
    .join("\n");

  const footer =
    total > shown
      ? `\n\n_Ask about a person or project (e.g. "tasks in progress for Oscar") to narrow this down._`
      : "";
  return `${header}\n\n${list}${footer}`;
}

// A policy document's title names the policy ("Laptop Policy", "Student
// Policies", "Privacy Policy for Academic Tracker"). Tickets that only mention
// a policy ("Font Mismatch for 'Privacy Policy'…") have longer titles or start
// with an action verb, and are left out.
const POLICY_TITLE_SQL = String.raw`title ~* '^\s*([[:alnum:]&''-]+\s+){0,4}polic(y|ies)(\s+for\s+.{1,40})?\s*$'`;
const GUIDELINE_TITLE_SQL = String.raw`title ~* '^\s*([[:alnum:]&''-]+\s+){0,3}(sop|handbook|guidelines|code of conduct)(\s+for\s+.{1,40})?\s*$'`;
// Postgres regex: \y is a word boundary (\b would mean backspace).
const ACTION_TITLE_SQL = String.raw`title ~* '^\s*(create|creating|working|work|review|read|complete|update|add|fix|fixed|make|draft|write)\y'`;

async function handlePolicyList(): Promise<string> {
  const rows = await query<NotionPageRow & { is_policy: boolean; content_chars: number }>(
    `
    SELECT DISTINCT ON (lower(trim(title)))
      id, title, url, owner, status, doc_type, parent_database_title,
      (${POLICY_TITLE_SQL}) AS is_policy,
      length(coalesce(content, '')) AS content_chars
    FROM notion_pages
    WHERE title IS NOT NULL
      AND (${POLICY_TITLE_SQL} OR ${GUIDELINE_TITLE_SQL})
      AND NOT (${ACTION_TITLE_SQL})
    -- Of duplicate titles keep the page with the most content.
    ORDER BY lower(trim(title)), length(coalesce(content, '')) DESC
    `,
  );

  if (!rows.length) {
    return "No policy documents found in the synced Notion data.";
  }

  const policies = rows.filter((row) => row.is_policy);
  const guidelines = rows.filter((row) => !row.is_policy);
  const renderItem = (row: NotionPageRow & { content_chars: number }) => {
    const title = row.title!.trim();
    const link = row.url ? `[**${title}**](${row.url})` : `**${title}**`;
    const meta = [
      row.owner?.trim() ? `owner: ${row.owner.trim()}` : "",
      row.content_chars < 100 ? "_page has little or no content yet_" : "",
    ].filter(Boolean);
    return `- ${link}${meta.length ? ` — ${meta.join(" · ")}` : ""}`;
  };

  let result = `## Policies documented in Notion (${policies.length})\n\n`;
  result += policies.length
    ? policies.map(renderItem).join("\n")
    : "_No pages titled as a policy were found._";
  if (guidelines.length) {
    result += `\n\n### Related SOPs, handbooks & guidelines (${guidelines.length})\n\n${guidelines.map(renderItem).join("\n")}`;
  }
  result += `\n\n_Ask about one of these (e.g. "what is the reimbursement policy?") for its details._`;
  return result;
}

const RECENT_UPDATES_WINDOW_DAYS = 14;
const RECENT_UPDATES_MIN_ROWS = 5;

async function handleRecentUpdates(): Promise<string> {
  const select = `
    SELECT id, title, url, owner, status, doc_type, parent_database_title, content, notion_edited_at::text
    FROM notion_pages
    WHERE title IS NOT NULL AND notion_edited_at IS NOT NULL
  `;
  let rows = await query<NotionPageRow & { notion_edited_at?: string | null }>(
    `${select}
      AND notion_edited_at >= (SELECT max(notion_edited_at) FROM notion_pages) - make_interval(days => $1)
    ORDER BY notion_edited_at DESC, title ASC
    LIMIT ${SQL_RESULT_LIMIT}`,
    [RECENT_UPDATES_WINDOW_DAYS],
  );
  let windowNote = `edited in the ${RECENT_UPDATES_WINDOW_DAYS} days before the last sync`;

  // A quiet fortnight should still show something useful.
  if (rows.length < RECENT_UPDATES_MIN_ROWS) {
    rows = await query<NotionPageRow & { notion_edited_at?: string | null }>(
      `${select} ORDER BY notion_edited_at DESC, title ASC LIMIT ${SQL_RESULT_LIMIT}`,
    );
    windowNote = "most recently edited";
  }

  if (!rows.length) {
    return "No recently edited pages found in the synced Notion data.";
  }

  // The same page can be synced several times (e.g. copies of a tech doc).
  const seen = new Set<string>();
  rows = rows.filter((row) => {
    const key = (row.title ?? "").trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const list = rows
    .map((row) => {
      const edited = row.notion_edited_at ? String(row.notion_edited_at).slice(0, 10) : "";
      const area = row.parent_database_title?.trim();
      return `- ${formatCompactListItem(row, [
        edited ? `edited: ${edited}` : "",
        area ? `in: ${area}` : "",
      ].filter(Boolean))}`;
    })
    .join("\n");

  return `## Latest updates in Notion — ${rows.length} page(s) ${windowNote}\n\n${list}`;
}

async function handleMetadataQueryInner(
  parsed: ParsedQuery,
): Promise<string | null> {
  if (parsed.kind === "people_list") {
    return handlePeopleList();
  }
  if (parsed.kind === "project_list") {
    return handleProjectList();
  }
  if (parsed.kind === "project_most_devs") {
    return handleProjectMostDevs();
  }
  if (parsed.kind === "project_member_breakdown") {
    return handleProjectMemberBreakdown();
  }
  if (parsed.kind === "status_list") {
    // The LLM classifier can pick status_list for "my tasks in progress";
    // a named person makes it an assignment query.
    if (parsed.personName?.trim()) {
      return handleMetadataQueryInner({ ...parsed, kind: "assigned_list", status: parsed.status ?? "active" });
    }
    return handleWorkspaceStatusList(parsed.status ?? "active");
  }
  if (parsed.kind === "policy_list") {
    return handlePolicyList();
  }
  if (parsed.kind === "recent_updates") {
    return handleRecentUpdates();
  }

  const personRaw = parsed.personName?.trim();
  const person = personRaw ? normalizePersonNameForMatch(personRaw) : undefined;
  const docTitle = parsed.docTitle?.trim();

  if (parsed.kind === "owner_list" && person) {
    const { personTerm, personName } = buildPersonMatchParams(person);
    const projectsOwnedQuery =
      /\b(?:which|what)\s+projects?\s+.+\s+the\s+owner\s+of/i.test(parsed.raw);
    const singularProject = /\bwhich\s+project\s+/i.test(parsed.raw);

    const rows = await query<NotionPageRow>(
      `
      SELECT id, title, url, owner, created_by, last_edited_by, doc_type, status, content
      FROM notion_pages
      WHERE ${personColumnMatchSql("owner", 1, 2)}
      ORDER BY
        CASE
          WHEN lower(coalesce(status, '')) IN ('in development', 'in progress', 'testing', 'prod ready') THEN 0
          WHEN lower(coalesce(status, '')) = 'backlog' THEN 1
          ELSE 2
        END,
        title ASC
      LIMIT ${SQL_RESULT_LIMIT}
      `,
      [personTerm, personName],
    );
    if (!rows.length) return null;

    const seenTitles = new Set<string>();
    const uniqueRows = rows.filter((row) => {
      const key = (row.title || "").trim().toLowerCase();
      if (!key || seenTitles.has(key)) return false;
      seenTitles.add(key);
      return true;
    });

    const ownerName = uniqueRows[0]?.owner || person;
    const activeRows = uniqueRows.filter((row) =>
      /in development|in progress|testing|prod ready/i.test(row.status || ""),
    );
    const lines: string[] = [];

    if (singularProject && uniqueRows.length > 1) {
      const highlights = (activeRows.length ? activeRows : uniqueRows)
        .slice(0, 5)
        .map((row) => `**${row.title}**`)
        .join(", ");
      lines.push(
        `**${ownerName}** is listed as owner on **${uniqueRows.length}** projects in Notion — not just one. Active examples: ${highlights}.`,
        "",
      );
    } else if (singularProject && uniqueRows.length === 1) {
      const row = uniqueRows[0];
      lines.push(
        `**${ownerName}** is owner of **${formatDisplayLink(row.title || "Untitled", row.url)}**${row.status ? ` (status: ${row.status})` : ""}.`,
        "",
      );
    }

    const label = projectsOwnedQuery
      ? `project(s) where **${person}** is owner`
      : `page(s) owned by **${person}**`;

    lines.push(
      formatListHeader(uniqueRows.length, label),
      "",
      formatRows(uniqueRows, (row) => {
        return formatDetailedListItem(row);
      }),
    );

    return lines.join("\n");
  }

  if (parsed.kind === "created_by_list" && person) {
    const rows = await query<NotionPageRow>(
      `
      SELECT id, title, url, owner, created_by, last_edited_by, doc_type, status, content
      FROM notion_pages
      WHERE lower(coalesce(created_by, '')) LIKE lower($1) ESCAPE '\\'
      ORDER BY title ASC
      LIMIT ${SQL_RESULT_LIMIT}
      `,
      [`%${escapeLike(person)}%`],
    );
    if (!rows.length) return null;
    return `${formatListHeader(rows.length, `created by ${person}`)}\n\n${formatRows(
      rows,
      (row) => {
        return formatDetailedListItem(
          row,
          [row.created_by ? `created by: ${row.created_by}` : ""].filter(Boolean),
        );
      },
    )}`;
  }

  if (parsed.kind === "assigned_list") {
    const { dateStart, dateEnd } = resolveDateRange(parsed.raw);
    const year = parsed.year;
    const yearStart = dateStart ?? (year ? `${year}-01-01` : null);
    const yearEnd = dateEnd ?? (year ? `${year + 1}-01-01` : null);

    const hasExplicitFilter = !!(parsed.personName || parsed.docTitle);
    const useGlobalDateQuery = !hasExplicitFilter && !!(yearStart && yearEnd);
    const statusSql = statusFilterSql(parsed.status);

    let rows: (NotionPageRow & { notion_edited_at?: string | null })[] = [];
    let isWorkspace = true;

    if (useGlobalDateQuery) {
      isWorkspace = docTitle ? isWorkspaceScope(docTitle) : true;
      const normalizedTopic = !isWorkspace && docTitle ? normalizeTopic(docTitle) : "";
      const topicTerm =
        !isWorkspace && normalizedTopic.length >= 3
          ? `%${escapeLike(normalizedTopic)}%`
          : !isWorkspace && docTitle
            ? `%${escapeLike(docTitle)}%`
            : null;

      rows = await query<NotionPageRow & { notion_edited_at?: string | null }>(
        `
        SELECT id, title, url, owner, created_by, last_edited_by, doc_type, parent_database_title, status, content, notion_edited_at::text
        FROM notion_pages
        WHERE
          (
            notion_edited_at IS NOT NULL
            AND notion_edited_at >= $1::timestamptz
            AND notion_edited_at < $2::timestamptz
          )
          AND (
            $3::text IS NULL
            OR lower(coalesce(title, '')) LIKE lower($3) ESCAPE '\\'
            OR lower(coalesce(content, '')) LIKE lower($3) ESCAPE '\\'
          )
          ${statusSql}
        ORDER BY
          notion_edited_at DESC NULLS LAST,
          title ASC
        LIMIT ${SQL_RESULT_LIMIT}
        `,
        [yearStart, yearEnd, topicTerm],
      );
    } else if (person) {
      const { personTerm, personName } = buildPersonMatchParams(person);
      isWorkspace = docTitle ? isWorkspaceScope(docTitle) : true;
      const normalizedTopic = !isWorkspace && docTitle ? normalizeTopic(docTitle) : "";
      const topicTerm =
        !isWorkspace && normalizedTopic.length >= 3
          ? `%${escapeLike(normalizedTopic)}%`
          : !isWorkspace && docTitle
            ? `%${escapeLike(docTitle)}%`
            : null;
      const assigneeInContentSql = `
        (
          (owner IS NULL OR trim(owner) = '')
          AND (
            lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\'
            OR lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
          )
        )
      `;
      const ownerMatchSql = personColumnMatchSql("owner", 1, 2);

      // ── Stage 1: title / content LIKE matching ────────────────────────────
      if (rows.length === 0) {
        rows = await query<NotionPageRow & { notion_edited_at?: string | null }>(
          `
          SELECT id, title, url, owner, created_by, last_edited_by, doc_type, parent_database_title, status, content, notion_edited_at::text
          FROM notion_pages
          WHERE
            (${ownerMatchSql} OR ${assigneeInContentSql})
            ${statusSql}
            AND (
              $3::text IS NULL
              OR lower(coalesce(title, '')) LIKE lower($3) ESCAPE '\\'
              OR lower(coalesce(content, '')) LIKE lower($3) ESCAPE '\\'
            )
            AND (
              $4::text IS NULL
              OR (
                notion_edited_at IS NOT NULL
                AND notion_edited_at >= $4::timestamptz
                AND notion_edited_at < $5::timestamptz
              )
            )
          ORDER BY
            CASE WHEN ${ownerMatchSql} THEN 0 ELSE 1 END,
            notion_edited_at DESC NULLS LAST,
            title ASC
          LIMIT ${person && asksForProjectsOnly(parsed.raw) ? 200 : SQL_RESULT_LIMIT}
          `,
          [personTerm, personName, topicTerm, yearStart, yearEnd],
        );
      }

      // ── Stage 2: content-aware in-memory project filter ───────────────────
      // When Stage 2 returned rows, apply filterPagesForProjectTopic to refine
      // them by topic (with AND-token strictness to avoid cross-project matches).
      if (!isWorkspace && docTitle && rows.length > 0) {
        const filtered = rows.filter((row) => rowMatchesProject(row, docTitle));
        rows = filtered;
      }

      // ── Stage 3: project-aware fallback over person+status rows ────────────
      if (!isWorkspace && docTitle && rows.length === 0) {
        const allPersonRows = await query<NotionPageRow & { notion_edited_at?: string | null }>(
          `
          SELECT id, title, url, owner, created_by, last_edited_by, doc_type, parent_database_title, status, content, notion_edited_at::text
          FROM notion_pages
          WHERE (${ownerMatchSql} OR ${assigneeInContentSql})
            ${statusSql}
            AND (
              $3::text IS NULL
              OR (
                notion_edited_at IS NOT NULL
                AND notion_edited_at >= $3::timestamptz
                AND notion_edited_at < $4::timestamptz
              )
            )
          ORDER BY notion_edited_at DESC NULLS LAST, title ASC
          LIMIT 200
          `,
          [personTerm, personName, yearStart, yearEnd],
        );
        // Only return rows that can be associated with the requested project.
        // Returning all person rows here leaks tasks from other projects.
        const filtered = allPersonRows.filter((row) => rowMatchesProject(row, docTitle));
        rows = filtered;
      }
    }

    // Enforce the requested stage again after project matching. This protects
    // the response from inconsistent Notion status labels or a stale query path.
    if (parsed.status) {
      rows = rows.filter((row) => rowMatchesRequestedStatus(row, parsed.status));
    }

    const dateNote = formatDateNote(parsed.raw, dateStart, dateEnd, year);
    const yearNote = dateNote;

    if (person && asksForProjectsOnly(parsed.raw)) {
      return formatAssignedProjectsAnswer(person, rows, yearNote);
    }

    if (!rows.length) {
      if (useGlobalDateQuery) {
        const cleanedDateNote = dateNote.trim();
        return cleanedDateNote ? `No tasks found ${cleanedDateNote}.` : "No tasks found in synced Notion.";
      }
      // Attempt to suggest possible assignee names when the person is not in the directory
      const directory = await getPeopleDirectory();
      const normalizedPerson = normalizePersonNameForMatch(person ?? "");
      const exactDirectoryMatch = directory.some(
        (member) => normalizePersonNameForMatch(member.name) === normalizedPerson,
      );
      if (!exactDirectoryMatch) {
        const matches = directory
          .filter((member) =>
            normalizePersonNameForMatch(member.name).startsWith(normalizedPerson),
          )
          .map((member) => member.name);
        if (matches.length) {
          const suggestionList = matches.map(m => `**${m}**`).join(', ');
          return `No tasks found for **${person}**${yearNote}.\n\nDid you mean: ${suggestionList}?`;
        }
        return `No tasks found for **${person ?? "Me"}**${yearNote}.\n\n_No assignee found in Notion._`;
      }
      // Person IS in the directory — give a context-aware no-results message
      const projectNote = !isWorkspace && docTitle ? ` in the **${docTitle}** project` : "";
      const statusNote = parsed.status === "done" ? " with status **Done**"
        : parsed.status === "active" ? " with status **In Progress**"
        : "";
      return `No tasks found for **${person ?? "Me"}**${projectNote}${statusNote}${yearNote}.`;
    }

    const listLabel = useGlobalDateQuery
      ? `${asksForTasksOnly(parsed.raw) ? "task(s)" : "page(s)"}${yearNote}${!isWorkspace && docTitle ? ` matching "${docTitle}"` : ""}`
      : asksForTasksOnly(parsed.raw)
        ? `task(s) assigned to ${person}${yearNote}${!isWorkspace && docTitle ? ` matching "${docTitle}"` : ""}`
        : `page(s) assigned to ${person}${yearNote}${!isWorkspace && docTitle ? ` matching "${docTitle}"` : ""}`;

    return `${formatListHeader(rows.length, listLabel)}\n\n${formatRows(
      rows,
      (row) => {
        const edited =
          "notion_edited_at" in row && row.notion_edited_at
            ? String(row.notion_edited_at).slice(0, 10)
            : "";
        return formatDetailedListItem(
          row,
          [
            row.owner ? `assignee: ${row.owner}` : "assignee: Unknown",
            edited ? `edited: ${edited}` : "",
          ].filter(Boolean),
        );
      },
    )}`;
  }

  if (parsed.kind === "worked_on_list" && person) {
    const { personTerm, personName } = buildPersonMatchParams(person);
    const isWorkspace = docTitle ? isWorkspaceScope(docTitle) : true;
    const effectiveTopic =
      !isWorkspace && docTitle && !isNoiseTopic(docTitle) ? docTitle : undefined;
    const normalizedTopic = effectiveTopic
      ? normalizeTopic(effectiveTopic)
      : "";
    const topicTerm = normalizedTopic
      ? `%${escapeLike(normalizedTopic)}%`
      : null;
    const taskListQuery = /\b(?:which|what)\s+tasks?\b/i.test(parsed.raw);

    const { dateStart, dateEnd } = resolveDateRange(parsed.raw);
    const year = parsed.year;
    const yearStart = dateStart ?? (year ? `${year}-01-01` : null);
    const yearEnd = dateEnd ?? (year ? `${year + 1}-01-01` : null);

    const personPropertyInContentSql = `
      (
        (
          lower(coalesce(content, '')) LIKE '%captain:%'
          OR lower(coalesce(content, '')) LIKE '%assignee:%'
          OR lower(coalesce(content, '')) LIKE '%assign:%'
          OR lower(coalesce(content, '')) LIKE '%assigned:%'
        )
        AND lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\'
      )
    `;

    const personFieldMatchSql = `
      (
        ${personColumnsMatchSql(["owner", "created_by", "last_edited_by"], 1, 2)}
        OR ${personPropertyInContentSql}
      )
    `;

    const personMatchSql = topicTerm
      ? `
      (
        ${personFieldMatchSql}
        OR lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
        OR lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\'
      )
    `
      : personFieldMatchSql;

    // match_source is computed once in `matched`, then reused for both the
    // displayed label and the sort order — previously the same CASE logic
    // was written out three times (label, an unused inline sort case, and
    // again in ORDER BY) and had to be hand-kept in sync across all three.
    const rows = await query<WorkedOnRow>(
      `
      WITH matched AS (
        SELECT
          id, title, url, owner, created_by, last_edited_by, doc_type, status, content,
          notion_edited_at::text AS notion_edited_at,
          CASE
            WHEN ${personColumnMatchSql("owner", 1, 2)} THEN 'owner'
            WHEN ${personPropertyInContentSql} THEN 'assignee'
            WHEN ${personColumnMatchSql("created_by", 1, 2)} THEN 'creator'
            WHEN ${personColumnMatchSql("last_edited_by", 1, 2)} THEN 'last editor'
            ELSE 'mentioned'
          END AS match_source
        FROM notion_pages
        WHERE ${personMatchSql}
        AND (
          $3::text IS NULL
          OR lower(coalesce(title, '')) LIKE lower($3) ESCAPE '\\'
          OR lower(coalesce(content, '')) LIKE lower($3) ESCAPE '\\'
        )
        AND (
          $4::text IS NULL
          OR (
            notion_edited_at IS NOT NULL
            AND notion_edited_at >= $4::timestamptz
            AND notion_edited_at < $5::timestamptz
          )
        )
      )
      SELECT *,
        CASE match_source
          WHEN 'owner' THEN 1
          WHEN 'assignee' THEN 2
          WHEN 'creator' THEN 3
          ELSE 9
        END AS sort_rank
      FROM matched
      ORDER BY sort_rank, notion_edited_at DESC NULLS LAST, title ASC
      LIMIT ${asksForProjectsOnly(parsed.raw) ? 200 : SQL_RESULT_LIMIT}
      `,
      [personTerm, personName, topicTerm, yearStart, yearEnd],
    );
    const dateNote = formatDateNote(parsed.raw, dateStart, dateEnd, year);
    const yearNote = dateNote;

    if (asksForProjectsOnly(parsed.raw)) {
      return formatAssignedProjectsAnswer(person, rows, yearNote);
    }
    if (!rows.length) return null;

    const label = taskListQuery
      ? `${person} worked on${yearNote}`
      : `associated with ${person}${effectiveTopic ? ` and matching "${effectiveTopic}"` : ""}${yearNote}`;

    return `${formatListHeader(rows.length, label)}\n\n${formatRows(
      rows,
      (row) => {
        const who =
          row.match_source === "owner"
            ? `owner: ${row.owner || "Unknown"}`
            : row.match_source === "assignee"
              ? "assignee/captain"
              : row.match_source === "creator"
                ? `created by: ${row.created_by || "Unknown"}`
                : row.match_source === "last editor"
                  ? `last edited by: ${row.last_edited_by || "Unknown"}`
                  : "mentioned";
        return formatDetailedListItem(
          row,
          [
            who,
            row.notion_edited_at
              ? `last edited: ${new Date(row.notion_edited_at).toLocaleDateString()}`
              : "",
          ].filter(Boolean),
        );
      },
    )}`;
  }

  if (parsed.kind === "project_manager_of" && docTitle) {
    const normalizedTopic = normalizeTopic(docTitle);
    const topicTerm = `%${escapeLike(normalizedTopic || docTitle)}%`;
    const exactRows = await query<NotionPageRow>(
      `
      SELECT id, title, url, owner, created_by, last_edited_by, doc_type, status, content
      FROM notion_pages
      WHERE lower(coalesce(title, '')) = lower($1)
      LIMIT 1
      `,
      [normalizedTopic || docTitle],
    );

    if (exactRows.length) {
      const row = exactRows[0];
      const ownerName = row.owner?.trim();
      if (ownerName) {
        return row.url
          ? `${ownerName}\n\n${formatDisplayLink(row.title || docTitle, row.url)}`
          : ownerName;
      }
      return null;
    }

    const rows = await query<NotionPageRow>(
      `
      SELECT id, title, url, owner, created_by, last_edited_by, doc_type, status, content
      FROM notion_pages
      WHERE
        (
          lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
          OR lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\'
        )
        AND (
          lower(coalesce(owner, '')) <> ''
          OR lower(coalesce(content, '')) LIKE '%project manager%'
          OR lower(coalesce(content, '')) LIKE '%project lead%'
          OR lower(coalesce(content, '')) LIKE '%manager:%'
          OR lower(coalesce(content, '')) LIKE '%pm:%'
          OR lower(coalesce(content, '')) LIKE '%owner:%'
        )
      ORDER BY
        CASE WHEN lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\' THEN 0 ELSE 1 END,
        title ASC
      LIMIT ${SQL_RESULT_LIMIT}
      `,
      [topicTerm],
    );
    if (!rows.length) return null;
    return `${formatListHeader(rows.length, `with possible project manager/lead info for "${docTitle}"`)}\n\n${formatRows(
      rows,
      (row) => {
        const metadata = [
          row.owner ? `owner/assignee: ${row.owner}` : "",
          row.status ? `status: ${row.status}` : "",
          row.doc_type ? `type: ${row.doc_type}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const snippet = compactSnippet(row.content, 700);
        return `**${formatDisplayLink(row.title || "Untitled", row.url)}**${metadata ? ` — ${metadata}` : ""}${snippet ? `\n  ${snippet}` : ""}`;
      },
    )}`;
  }

  if (parsed.kind === "team_roster" && docTitle) {
    const scopeTopic = extractProjectScopeTopic(parsed.raw, docTitle);
    const pages = await fetchProjectPages(scopeTopic);
    const members = await aggregatePeopleOnProject(pages);

    const isCountQuery = /\b(how\s+many|number\s+of|count)\b/i.test(parsed.raw);

    if (!members.length) {
      if (isCountQuery) {
        return `There are **0** team members working on **${scopeTopic}** in synced Notion data.`;
      }
      return [
        `### Team on **${scopeTopic}**`,
        "",
        `No people found in synced Notion for this project (checked **Owner**, **assignee/captain** lines, and **team roster** text in page content).`,
        "",
        `_Run **Sync changes**, or confirm pages mention the project name and list assignees in Notion._`,
      ].join("\n");
    }

    const tableHeader = [
      "| Team Member | Related Pages | Roster Roles / Context |",
      "| :--- | :---: | :--- |"
    ];
    const tableRows = members.map((member) => {
      const roles = member.roles.length
        ? member.roles.join(", ")
        : "mentioned";
      return `| **${member.name}** | ${member.pageCount} | _${roles}_ |`;
    });
    const tableMarkdown = [...tableHeader, ...tableRows].join("\n");

    if (isCountQuery) {
      const namesList = members.map(m => `**${m.name}**`).join(", ");
      return `There are **${members.length}** team members working on **${scopeTopic}**: ${namesList}.\n\n` +
             `Found across **${pages.length}** related page(s) in Notion.\n\n` +
             tableMarkdown;
    }

    return [
      `### Who is working on **${scopeTopic}**`,
      "",
      `Found **${members.length}** people across **${pages.length}** related page(s) in Notion (owner, assignee, captain, team roster, editor — not only formal Owner):`,
      "",
      tableMarkdown,
      "",
      `_Re-sync if someone is missing. Ask **"Who is the most active team member in ${scopeTopic}?"** for a ranked view._`,
    ].join("\n");
  }

  if ((parsed.kind === "person_project_membership" || parsed.kind === "assignee_project_check") && person && docTitle) {
    const scopeTopic = extractProjectScopeTopic(parsed.raw, docTitle);
    const pages = await fetchProjectPages(scopeTopic);
    const members = await aggregatePeopleOnProject(pages);

    const isOwnerQuery = /\b(owner|manager|pm|lead)\b/i.test(parsed.raw);
    const targetKey = personDedupeKey(person);
    const targetMember = members.find(m => {
      const memberKey = personDedupeKey(m.name);
      return memberKey === targetKey || memberKey.split(" ")[0] === targetKey.split(" ")[0];
    });

    if (targetMember) {
      if (isOwnerQuery) {
        const isOwnerOrPM = targetMember.roles.some(r => /owner|pm/i.test(r));
        if (isOwnerOrPM) {
          return `Yes. **${targetMember.name}** is the owner/manager of the **${scopeTopic}** project (roles: ${targetMember.roles.join(", ")}).`;
        } else {
          return `No. While **${targetMember.name}** is working on the **${scopeTopic}** project, they are not listed as the owner/manager (roles: ${targetMember.roles.join(", ")}).`;
        }
      }
      return `Yes. **${targetMember.name}** is working on the **${scopeTopic}** project (roles: ${targetMember.roles.join(", ")} across ${targetMember.pageCount} related page(s)).`;
    } else {
      if (parsed.kind === "assignee_project_check") {
        return `No. ${personRaw || person} doesn't appear to work on ${scopeTopic}.`;
      }
      return `No. I couldn't find **${personRaw || person}** associated with the **${scopeTopic}** project in synced Notion data.`;
    }
  }

  if (parsed.kind === "team_activity" && docTitle) {
    const scopeTopic = extractProjectScopeTopic(parsed.raw, docTitle);
    const isLeastActive = /\b(least|lowest|bottom)\s+active\b/i.test(
      parsed.raw,
    );
    const pages = await fetchProjectPages(scopeTopic);
    const members = await aggregatePeopleOnProject(pages);
    const ranked = isLeastActive ? [...members].reverse() : members;

    if (!ranked.length) {
      return [
        `### ${isLeastActive ? "Least active" : "Most active"} in **${scopeTopic}**`,
        "",
        `Synced Notion pages for **${scopeTopic}** do not list people as owner, assignee, or in team roster text.`,
        "",
        `_Try **Sync changes**, or ask **"Who all are working on ${scopeTopic}?"** for the full team list._`,
      ].join("\n");
    }

    const top = ranked[0];
    const tableHeader = [
      "| Team Member | Related Pages | Key Roles |",
      "| :--- | :---: | :--- |"
    ];
    const tableRows = ranked.slice(0, 15).map((member) => {
      const roles = member.roles.slice(0, 3).join(", ") || "mentioned";
      return `| **${member.name}** | ${member.pageCount} | _${roles}_ |`;
    });
    const tableMarkdown = [...tableHeader, ...tableRows].join("\n");

    return [
      `### ${isLeastActive ? "Least active" : "Most active"} in **${scopeTopic}** (by related Notion pages)`,
      "",
      `**${isLeastActive ? "Least active match" : "Top match"}:** **${top.name}** — ${top.pageCount} related page(s).`,
      "",
      tableMarkdown,
      "",
      `_Counts owner, assignee, captain, team roster, and editor signals on pages matching **${scopeTopic}**. Re-sync if data looks stale._`,
    ].join("\n");
  }

  if (parsed.kind === "blocker_list") {
    const applyScope = docTitle && !isWorkspaceScope(docTitle);
    const scopeTerm = applyScope
      ? `%${escapeLike(normalizeTopic(docTitle))}%`
      : null;
    const rows = await query<NotionPageRow>(
      `
      SELECT id, title, url, owner, status, doc_type, content
      FROM notion_pages
      WHERE
        (
          lower(coalesce(status, '')) LIKE '%block%'
          OR lower(coalesce(status, '')) IN ('on hold', 'waiting', 'stuck')
        )
        ${scopeTerm ? `AND (lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\' OR lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\')` : ""}
      ORDER BY
        CASE WHEN lower(coalesce(status, '')) LIKE '%block%' THEN 0 ELSE 1 END,
        title ASC
      LIMIT ${SQL_RESULT_LIMIT}
      `,
      scopeTerm ? [scopeTerm] : [],
    );

    if (!rows.length) {
      return `No pages with **Blocked** or **On Hold** status found${docTitle && !isWorkspaceScope(docTitle) ? ` for "${docTitle}"` : " in synced Notion data"}.`;
    }

    return formatBlockerListAnswer(rows, docTitle);
  }

  if (parsed.kind === "project_eta" && docTitle) {
    return buildProjectEtaAnswer(docTitle);
  }

  if (parsed.kind === "project_summary" && docTitle) {
    return buildProjectSummary(docTitle);
  }

  if (parsed.kind === "compare_pages" && docTitle && parsed.compareTitleB) {
    return buildComparePages(docTitle, parsed.compareTitleB);
  }

  if (parsed.kind === "risks_for" && docTitle) {
    return buildRisksAnswer(docTitle);
  }

  if (parsed.kind === "onboarding_tasks") {
    return buildOnboardingTasksAnswer();
  }

  if (parsed.kind === "page_about" && docTitle) {
    const isCostQuestion =
      /\b(cost\s+estimation|cost\s+estimate|budget|pricing)\b/i.test(
        parsed.raw,
      );

    if (isCostQuestion) {
      const topicTerm = `%${escapeLike(docTitle)}%`;
      const costRows = await query<NotionPageRow & { content: string | null }>(
        `
        SELECT id, title, url, owner, created_by, doc_type, status, content
        FROM notion_pages
        WHERE
          (lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
           OR lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\')
          AND (
            lower(coalesce(title, '')) LIKE '%cost%'
            OR lower(coalesce(title, '')) LIKE '%budget%'
            OR lower(coalesce(content, '')) LIKE '%cost estimation%'
          )
        ORDER BY
          CASE WHEN lower(coalesce(title, '')) LIKE '%cost estimation%' THEN 0
               WHEN lower(coalesce(title, '')) LIKE '%cost%' THEN 1
               ELSE 2 END,
          length(coalesce(title, '')) ASC
        LIMIT 3
        `,
        [topicTerm],
      );
      if (costRows[0]) {
        return formatCostEstimationPage(costRows[0]);
      }
    }

    const rows = await lookupByTitle(docTitle, true);
    if (!rows.length) return pageNotSyncedMessage(docTitle);

    if (rows.length === 1) {
      const row = rows[0];
      if (isCostQuestion || /₹|cost estimation/i.test(row.content ?? "")) {
        return formatCostEstimationPage(row);
      }
      const { name: ownerName, label: ownerLabel } = resolvePageOwner(row);
      if (!row.owner && ownerName) row.owner = ownerName;
      return formatPageCard(row);
    }

    return `### ${rows.length} pages matching "${docTitle}"\n\n${formatRows(
      rows,
      (row) => {
        const snippet = compactSnippet(row.content, 220);
        return `**${formatDisplayLink(row.title || "Untitled", row.url)}**${snippet ? ` — ${snippet}` : ""}`;
      },
    )}\n\n_Ask about one page by full title for a detailed summary._`;
  }

  if (parsed.kind === "topic_list" && docTitle) {
    const rows = await query<NotionPageRow>(
      `
      SELECT id, title, url, owner, created_by, last_edited_by, doc_type, status
      FROM notion_pages
      WHERE lower(coalesce(title, '')) LIKE lower($1) ESCAPE '\\'
      ORDER BY title ASC
      LIMIT ${SQL_RESULT_LIMIT}
      `,
      [`%${escapeLike(docTitle)}%`],
    );
    if (!rows.length) return null;
    return `### ${rows.length} docs matching "${docTitle}"\n\n${formatRows(
      rows,
      (row) =>
        `**${formatDisplayLink(row.title || "Untitled", row.url)}** *(Status: ${row.status || "Unknown"} · Owner: ${row.owner || "Unknown"} · Created by: ${row.created_by || "Unknown"})*`,
    )}`;
  }

  if (parsed.kind === "owner_of" && docTitle) {
    const rows = await lookupByTitle(docTitle);
    if (!rows.length) return null;
    if (rows.length === 1) {
      const row = rows[0];
      // The page creator/editor is not necessarily its owner. If Notion has
      // no Owner property, let RAG inspect the page content instead of
      // presenting unrelated metadata as ownership.
      if (!row.owner?.trim()) return null;
      return `**Owner/assignee of "${row.title || docTitle}":** ${row.owner.trim()}${
        row.url ? `\n\n${formatDisplayLink("Open in Notion", row.url)}` : ""
      }`;
    }
    if (rows.every((row) => !row.owner?.trim())) return null;
    return `### ${rows.length} matching docs for "${docTitle}"\n\n${formatRows(
      rows,
      (row) => `**${formatDisplayLink(row.title || "Untitled", row.url)}** — Owner/assignee: **${row.owner || "Not specified"}**`,
    )}`;
  }

  if (parsed.kind === "created_by_of" && docTitle) {
    const rows = await lookupByTitle(docTitle);
    if (!rows.length) return null;
    if (rows.length === 1) {
      const row = rows[0];
      return `**"${row.title || docTitle}"** was created by: **${row.created_by || "Unknown"}**${
        row.url ? `\n\n${formatDisplayLink("Open in Notion", row.url)}` : ""
      }`;
    }
    return `### ${rows.length} matching docs for "${docTitle}"\n\n${formatRows(
      rows,
      (row) =>
        `**${formatDisplayLink(row.title || "Untitled", row.url)}** — Created by: **${row.created_by || "Unknown"}**`,
    )}`;
  }

  if (parsed.kind === "assigned_to_of" && docTitle) {
    const rows = await lookupByTitle(docTitle);
    if (!rows.length) return null;
    if (rows.length === 1) {
      const row = rows[0];
      const assignedTo = row.owner || null;
      const fallbackDetails = [
        row.created_by ? `Created by: **${row.created_by}**` : "",
        row.last_edited_by ? `Last edited by: **${row.last_edited_by}**` : "",
        row.status ? `Status: **${row.status}**` : "",
      ].filter(Boolean);

      if (assignedTo) {
        return `**"${row.title || docTitle}"** is assigned to: **${assignedTo}**${
          row.url ? `\n\n${formatDisplayLink("Open in Notion", row.url)}` : ""
        }`;
      }

      return `I found **"${row.title || docTitle}"**, but no assignee/owner property is stored for this page.\n\n${fallbackDetails.join(
        "\n",
      )}${row.url ? `\n\n${formatDisplayLink("Open in Notion", row.url)}` : ""}`;
    }
    return `### ${rows.length} matching docs for "${docTitle}"\n\n${formatRows(
      rows,
      (row) =>
        `**${formatDisplayLink(row.title || "Untitled", row.url)}** — Assigned/Owner: **${row.owner || "Not stored"}**`,
    )}`;
  }

  if (parsed.kind === "type_of" && docTitle) {
    const rows = await lookupByTitle(docTitle);
    if (!rows.length) return null;
    if (rows.length === 1) {
      const row = rows[0];
      return `**Type of "${row.title || docTitle}":** ${row.doc_type || "Unknown"}${
        row.url ? `\n\n${formatDisplayLink("Open in Notion", row.url)}` : ""
      }`;
    }
    return `### ${rows.length} matching docs for "${docTitle}"\n\n${formatRows(
      rows,
      (row) =>
        `**${formatDisplayLink(row.title || "Untitled", row.url)}** — Type: **${row.doc_type || "Unknown"}**`,
    )}`;
  }

  if (parsed.kind === "status_of" && docTitle) {
    const rows = await lookupProjectStatusPages(docTitle);
    if (!rows.length) return null;

    const withStatus = rows.filter((row) => row.status?.trim());
    const header = `### Progress on **${docTitle}** (${rows.length} related page(s) in Notion)`;

    if (rows.length === 1) {
      const row = rows[0];
      const meta = [
        row.status ? `Status: **${row.status}**` : "Status: _not set_",
        row.owner ? `Owner: ${row.owner}` : "",
        row.created_by ? `Created by: ${row.created_by}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `${header}\n\n**${formatDisplayLink(row.title || docTitle, row.url)}** — ${meta}${
        row.url ? `\n\n${formatDisplayLink("Open in Notion", row.url)}` : ""
      }`;
    }

    const statusNote =
      withStatus.length > 0
        ? `_Statuses below come from Notion page properties (not AI inference)._`
        : `_No Status field stored on these pages — try opening the main project page in Notion._`;

    return `${header}\n\n${statusNote}\n\n${formatRows(rows, (row) => {
      const meta = [
        row.status ? `status: **${row.status}**` : "status: _not set_",
        row.owner ? `owner: ${row.owner}` : "",
        row.doc_type ? `type: ${row.doc_type}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `**${formatDisplayLink(row.title || "Untitled", row.url)}** — ${meta}`;
    })}`;
  }

  if (parsed.kind === "activity_summary" && person) {
    const { personTerm, personName } = buildPersonMatchParams(person);
    const isWorkspace = docTitle ? isWorkspaceScope(docTitle) : true;
    const normalizedTopic = !isWorkspace && docTitle ? normalizeTopic(docTitle) : "";
    const topicTerm = normalizedTopic
      ? `%${escapeLike(normalizedTopic)}%`
      : null;
    const { dateStart, dateEnd } = resolveDateRange(parsed.raw);
    const year = parsed.year;
    const yearStart = dateStart ?? (year ? `${year}-01-01` : null);
    const yearEnd = dateEnd ?? (year ? `${year + 1}-01-01` : null);
    const workingOnQuery = /\bworking\s+on\b|\bworking\s+currently\b/i.test(
      parsed.raw,
    );
    const projectNameQuery = wantsProjectNameAnswer(parsed.raw);

    const historicalWork = isHistoricalWorkQuery(parsed.raw);
    const listAllProjects = wantsAllProjectsList(parsed.raw);
    const rowLimit =
      yearStart && (historicalWork || listAllProjects)
        ? HISTORICAL_PROJECT_LIMIT
        : SQL_RESULT_LIMIT;

    async function fetchActivityRows(requireYear: boolean) {
      return findPersonActivityRows({
        personTerm,
        fuzzyPersonTerm: personName,
        topicTerm,
        requireYear,
        yearStart,
        yearEnd,
        rowLimit,
      });
    }

    let primaryRows = await fetchActivityRows(Boolean(yearStart));
    let usedYearFallback = false;
    if (!primaryRows.length && yearStart && workingOnQuery) {
      primaryRows = await fetchActivityRows(false);
      primaryRows = primaryRows.filter((row) => isActiveStatus(row.status));
      usedYearFallback = primaryRows.length > 0;
    }

    const rows = primaryRows.length
      ? primaryRows
      : await query<ActivityRow>(
          `
          SELECT
            id,
            title,
            url,
            owner,
            created_by,
            last_edited_by,
            doc_type,
            status,
            notion_edited_at::text AS notion_edited_at,
            'mentioned in page text' AS activity_role,
            9 AS role_rank,
            50 AS status_rank
          FROM notion_pages
          WHERE
            lower(coalesce(content, '')) LIKE lower($1) ESCAPE '\\'
            AND (
              $2::text IS NULL
              OR lower(coalesce(title, '')) LIKE lower($2) ESCAPE '\\'
              OR lower(coalesce(content, '')) LIKE lower($2) ESCAPE '\\'
            )
            AND (
              $3::text IS NULL
              OR (
                notion_edited_at IS NOT NULL
                AND notion_edited_at >= $3::timestamptz
                AND notion_edited_at < $4::timestamptz
              )
            )
          ORDER BY status_rank ASC, notion_edited_at DESC NULLS LAST, title ASC
          LIMIT ${SQL_RESULT_LIMIT}
          `,
          [personTerm, topicTerm, yearStart, yearEnd],
        );

    if (!primaryRows.length) {
      // Only the plain-text-mention fallback needs this: every row there
      // shares the same role_rank (there's no owner/assignee signal), so a
      // secondary sort by substring-match strength is a reasonable
      // tiebreaker. When primaryRows came back, they already carry a correct
      // role_rank-based order from SQL (owner ranked above last-editor,
      // etc.) — re-sorting by calculateActivityScore here previously
      // silently overrode that, because its weights rank last_edited_by (10)
      // above owner (5), which contradicts the SQL ordering's intent.
      rows.sort(
        (a, b) =>
          calculateActivityScore(b, person) - calculateActivityScore(a, person),
      );
    }

    console.log("[retrieval_debug]", {
      rows: rows.length,
      topResult: rows[0]?.title ?? null,
    });

    const dateNote = formatDateNote(parsed.raw, dateStart, dateEnd, year);
    const yearNote = dateNote;

    if (!rows.length) {
      if (yearStart) {
        return (
          `No Notion pages found for **${person}**${yearNote} in synced data.\n\n` +
          `_This means no pages were edited or assigned to **${person}**${yearNote} according to Notion's last-edited date._\n\n` +
          `_If work happened, try **Sync changes** to refresh Notion data._`
        );
      }
      return (
        `No Notion pages found for **${person}**${docTitle ? ` matching "${docTitle}"` : ""} in synced Notion.\n\n` +
        `_Try **Sync changes** if assignments were updated recently._`
      );
    }
    const topicNote = docTitle ? ` (filtered by "${docTitle}")` : "";
    const activeRows = rows.filter((row) => isActiveStatus(row.status));
    const top = (workingOnQuery && activeRows.length ? activeRows : rows)[0];
    const editedLabel = top.notion_edited_at
      ? new Date(top.notion_edited_at).toLocaleDateString()
      : "date not stored — re-sync to refresh";

    const usedMentionsOnly = primaryRows.length === 0;
    const yearRows = year
      ? rows.filter((row) => row.notion_edited_at?.startsWith(String(year)))
      : rows;
    const ownerRows = rows.filter((row) => row.activity_role === "owner");
    const themeSource = ownerRows.length ? ownerRows : rows.slice(0, 10);
    const projectTheme = inferProjectTheme(themeSource);
    const hubPage =
      projectTheme &&
      collectProjectThemes(themeSource).filter((t) => t === projectTheme)
        .length >= 2
        ? await lookupProjectHubPage(projectTheme)
        : null;

    if (projectNameQuery) {
      const yearActive = yearRows.filter((row) => isActiveStatus(row.status));
      const yearWorked = historicalWork ? yearRows : yearActive;
      const lines: string[] = [];

      // Year-scoped project questions — only use pages edited in that calendar year
      if (year) {
        if (!yearWorked.length) {
          const noWorkLabel = historicalWork
            ? `has **not worked on any project**`
            : `has **no project assigned**`;
          lines.push(
            `In **${year}**, **${person}** ${noWorkLabel} in synced Notion data (no owner, creator, assignee, or captain pages edited that year).`,
          );

          if (!historicalWork && yearRows.length) {
            const doneOnly = yearRows.filter(
              (row) => !isActiveStatus(row.status),
            );
            if (doneOnly.length) {
              lines.push(
                "",
                `_Related pages in ${year} are completed or released only (not current assignments):_`,
              );
              for (const row of doneOnly.slice(0, 3)) {
                lines.push(`- ${formatActivityRowLine(row)}`);
              }
            }
          }

          lines.push(
            "",
            `_Use **Sync changes** if Notion was updated recently._`,
          );
          return lines.join("\n");
        }

        const themes = collectProjectThemes(yearWorked);

        if (listAllProjects) {
          lines.push(
            `In **${year}**, **${person}** worked on **${themes.length || 1}** project area(s) in synced Notion data:`,
          );
          if (themes.length) {
            for (const theme of themes) {
              const hub = await lookupProjectHubPage(theme);
              lines.push(
                hub
                  ? `- **${theme}** — ${formatDisplayLink(hub.title || theme, hub.url)}`
                  : `- **${theme}**`,
              );
            }
          } else {
            lines.push(`- _(project name unclear — see tasks below)_`);
          }
          lines.push("", `**${yearWorked.length} related page(s):**`);
          for (const row of yearWorked.slice(0, 8)) {
            lines.push(`- ${formatActivityRowLine(row)}`);
          }
          if (yearWorked.length > 8) {
            lines.push("", `_+${yearWorked.length - 8} more pages in Notion._`);
          }
          return lines.join("\n");
        }

        const yearTheme = themes[0] ?? inferProjectTheme(yearWorked);
        const yearHub = yearTheme
          ? await lookupProjectHubPage(yearTheme)
          : null;
        const hubLine = yearHub
          ? formatDisplayLink(yearHub.title || yearTheme || "Project", yearHub.url)
          : yearTheme;

        const verb = historicalWork ? "worked on" : "is working on";
        lines.push(
          hubLine
            ? `In **${year}**, **${person}** ${verb} **${yearTheme}** (${hubLine}).`
            : `In **${year}**, **${person}** ${verb} **${yearWorked.length}** related page(s) in synced Notion data.`,
        );

        if (themes.length > 1) {
          lines.push(
            "",
            `_Also touched: ${themes.slice(1, 4).join(", ")}${themes.length > 4 ? "…" : ""}._`,
          );
        }

        lines.push(
          "",
          historicalWork
            ? "**Pages in that year:**"
            : "**Assigned in that year:**",
        );
        for (const row of yearWorked.slice(0, 6)) {
          lines.push(`- ${formatActivityRowLine(row)}`);
        }
        return lines.join("\n");
      }

      // No year — use owner pages; do not invent a hub from mention-only rows
      const ownerActive = (
        workingOnQuery && activeRows.length ? activeRows : rows
      ).filter((row) => row.activity_role === "owner");
      const displayRows = (
        ownerActive.length ? ownerActive : ownerRows.length ? ownerRows : rows
      ).slice(0, 4);
      const focusRow = displayRows[0];
      const themes = collectProjectThemes(themeSource);

      if (focusRow) {
        const focusMeta = [
          focusRow.status ? focusRow.status : "",
          focusRow.notion_edited_at
            ? `last edited ${new Date(focusRow.notion_edited_at).toLocaleDateString()}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(
          `**${person}** — strongest focus in synced Notion: **${formatDisplayLink(focusRow.title || "Untitled", focusRow.url)}**${focusMeta ? ` (${focusMeta})` : ""}.`,
        );
        if (themes.length > 1) {
          lines.push(
            `_Also associated with: ${themes.slice(0, 4).join(", ")}._`,
          );
        } else if (hubPage && projectTheme) {
          lines.push(
            `_Broader area: **${projectTheme}** — ${formatDisplayLink(hubPage.title || projectTheme, hubPage.url)}._`,
          );
        }
      } else if (!activeRows.length && !ownerRows.length) {
        lines.push(
          `**${person}** has **no active project assigned** in synced Notion data.`,
        );
        return lines.join("\n");
      } else {
        lines.push(
          `**${person}** — see owned/assigned pages below (no single hub page inferred).`,
        );
      }

      if (displayRows.length) {
        lines.push("", "**Active / recent tasks:**");
        for (const row of displayRows) {
          lines.push(`- ${formatActivityRowLine(row)}`);
        }
        if ((activeRows.length || rows.length) > displayRows.length) {
          lines.push(
            "",
            `_+${(activeRows.length || rows.length) - displayRows.length} more — ask "What projects is ${person} assigned to?" for the full list._`,
          );
        }
      }

      return lines.join("\n");
    }

    let summary: string;
    if (usedMentionsOnly) {
      summary = `No pages where **${person}** is owner, creator, or last editor${topicNote}${yearNote}. Below: pages that only **mention** the name (weaker signal).`;
    } else if (year && !usedYearFallback && yearRows.length === 0) {
      summary = `No Notion edits for **${person}** were recorded in **${year}** in synced data.`;
    } else if (usedYearFallback) {
      summary = [
        `No pages for **${person}** were edited in Notion during **${year}** in synced data.`,
        projectTheme
          ? `**Likely project:** ${projectTheme}${hubPage ? ` — ${formatDisplayLink(hubPage.title || projectTheme, hubPage.url)}` : ""}.`
          : `**Current in-progress work** (last known): **${top.title || "Untitled"}** — **${top.status || "unknown"}**, last edited ${editedLabel}.`,
      ].join(" ");
    } else if (workingOnQuery && activeRows.length) {
      const activeList = activeRows
        .slice(0, 5)
        .map((row) => `**${row.title || "Untitled"}** (${row.status})`)
        .join(", ");
      summary = projectTheme
        ? `**${person}** is working on **${projectTheme}**${yearNote}: ${activeList}${activeRows.length > 5 ? ` (+${activeRows.length - 5} more tasks)` : ""}.`
        : `**${person}** is working on (in progress / active)${yearNote}${topicNote}: ${activeList}${activeRows.length > 5 ? ` (+${activeRows.length - 5} more)` : ""}.`;
    } else {
      summary = `**Strongest match for ${person}**${topicNote}${yearNote}: **${top.title || "Untitled"}** (${top.activity_role}, last edited in Notion: ${editedLabel}).`;
    }

    const listLabel = workingOnQuery
      ? usedYearFallback
        ? "in-progress page(s) (no edits in that year — last known from Notion)"
        : `page(s)${yearNote}`
      : `page(s)${yearNote}`;

    const listCap = workingOnQuery ? 8 : SQL_RESULT_LIMIT;

    return `${summary}\n\n### ${rows.length} ${listLabel}\n\n${formatRows(
      rows.slice(0, listCap),
      (row) => {
        const meta = [
          row.activity_role ? `role: ${row.activity_role}` : "",
          row.owner ? `owner: ${row.owner}` : "",
          row.last_edited_by ? `last edited by: ${row.last_edited_by}` : "",
          row.created_by ? `created by: ${row.created_by}` : "",
          row.status ? `status: ${row.status}` : "",
          row.notion_edited_at
            ? `last edited in Notion: ${new Date(row.notion_edited_at).toLocaleDateString()}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ");
        return `**${formatDisplayLink(row.title || "Untitled", row.url)}** — ${meta}`;
      },
    )}`;
  }

  return null;
}
