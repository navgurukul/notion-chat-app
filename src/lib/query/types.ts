export type QueryKind =
  | "owner_list"
  | "owner_of"
  | "created_by_list"
  | "created_by_of"
  | "assigned_list"
  | "assigned_to_of"
  | "worked_on_list"
  | "project_manager_of"
  | "topic_list"
  | "type_of"
  | "status_of"
  | "activity_summary"
  | "team_activity"
  | "team_roster"
  | "blocker_list"
  | "project_eta"
  | "page_about"
  | "project_summary"
  | "compare_pages"
  | "risks_for"
  | "onboarding_tasks"
  | "people_list"
  | "project_list"
  | "project_most_devs"
  | "project_member_breakdown"
  | "analytics"
  | "semantic"
  | "smalltalk"
  | "person_project_membership"
  | "assignee_project_check"
  // The three kinds below come only from regex rules (parseWorkspaceListingQuery)
  // and are deliberately not offered to the LLM classifier: it picked
  // policy_list for "What is our remote work policy?" (one named policy).
  /** Workspace-wide pages filtered by status, e.g. "Which tasks are in progress?" */
  | "status_list"
  /** Policy documents in the workspace, e.g. "What policies are documented?" */
  | "policy_list"
  /** Most recently edited pages, e.g. "Summarize the latest project updates" */
  | "recent_updates";

export type QuerySource = "regex" | "llm" | "merged";

export type ParsedQuery = {
  kind: QueryKind;
  personName?: string;
  docTitle?: string;
  status?: "done" | "active";
  compareTitleB?: string;
  year?: number;
  /** 0–1 routing confidence for observability and fallback decisions */
  confidence: number;
  source: QuerySource;
  raw: string;
  parserConfidence?: number;
  requiresLlmVerification?: boolean;
  dateRange?: { dateStart: string | null; dateEnd: string | null };
  resolvedEntities?: any;
  reformulatedQuery?: string;
  lowConfidence?: boolean;
};

export type ClassifiedIntent = {
  intent: QueryKind;
  personName?: string | null;
  docTitle?: string | null;
  compareTitleB?: string | null;
  year?: number | null;
  confidence: number;
};
