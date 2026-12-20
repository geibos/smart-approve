import { test } from "node:test";
import assert from "node:assert/strict";
import { apiRead } from "./api-reads";

const mr = "projects/123/merge_requests/10";

test("GitLab reads are scoped to one project and one metadata route", () => {
  for (const route of [
    "merge_requests?state=opened&per_page=20", "merge_requests/10", "merge_requests/10/notes?per_page=100",
    "merge_requests/10/discussions", "merge_requests/10/commits", "pipelines/1/bridges",
    "pipelines?sha=abcdef01&ref=test%2Fbranch", "pipelines/1", "pipelines/1/jobs?page=2", "jobs", "jobs/9",
    "repository/tree?ref=main&path=src/lib", "repository/tags", "repository/branches",
    "repository/commits?ref_name=main", "repository/commits/abcdef01", "repository/tags/v1.2.3",
  ]) assert.equal(apiRead(["glab", "api", `projects/group%2Fsub%2Frepo/${route}`]), "gitlab", route);
  assert.equal(apiRead(["glab", "api", "-X", "GET", mr]), "gitlab");
  assert.equal(apiRead(["glab", "api", mr, "--method", "GET"]), "gitlab");
});

test("reject client overrides, uploads, credentials and scope escapes", () => {
  for (const args of [["--hostname", "other"], ["--paginate"], ["-f", "x=y"], ["-H", "x:y"], ["--input", "-"],
    ["-X", "POST"], ["-X", "GET", "-X", "GET"], [mr]]) {
    assert.equal(apiRead(["glab", "api", ...args, mr]), undefined, args.join(" "));
    assert.equal(apiRead(["glab", "api", mr, ...args]), undefined, args.join(" "));
  }
  for (const endpoint of ["https://other/" + mr, "/" + mr, "projects/:id/jobs", "projects/a%2F..%2Fb/jobs",
    "projects/a%252Fb/jobs", "projects/a/b/jobs", "projects/1", mr + "/raw", mr + "?per_page=1",
    ...["variables", "access_tokens", "jobs/1/trace", "jobs/1/artifacts", "pipelines/1/variables", "repository/files/a/raw",
      "merge_requests/1/raw_diffs", "merge_requests/1/diffs", "repository/compare?from=dev&to=main",
      "jobs?per_page=101", "jobs?per_page=1&per_page=2", "jobs?ref=x", "jobs?constructor=x",
      "jobs?private_token=x", "repository/tree?path=../x", "repository/tree?path=a%2F%2e%2e", "pipelines?ref=x%26a=b",
      "pipelines?ref=main#x", "repository/compare?from=main", "repository/compare?from=a&to=b&from_project_id=2",
    ].map(route => `projects/1/${route}`)]) assert.equal(apiRead(["glab", "api", endpoint]), undefined, endpoint);
});

test("MCP reads use exact tools, typed options and a fixed memory project", () => {
  for (const args of [
    ["mcp__jira_search", "project = TEST AND assignee = currentUser()", "--fields", "summary,status", "--limit", "50"],
    ["mcp__jira_get_issue", "TEST-3", "--fields", "*all", "--properties", "demo.key", "--include", "comments", "--comment-limit", "0"],
    ["mcp__confluence_get_page", "--page-id", "12", "--include-metadata"],
    ["mcp__confluence_get_page", "--title", "Пример страницы", "--space-key", "TEST"],
    ["mcp__confluence_search", 'space = "TEST"', "--limit", "5"],
    ["mcp__memory_search_notes", "--project", "agents", "--query", "test", "--search-type", "text", "--page-size", "5", "--output-format", "json"],
    ["mcp__memory_read_note", "--project", "agents", "inbox/Test note.md"],
    ["mcp__memory_bm_search", "--query", "test", "--mode", "text", "--project", "agents"],
    ["mcp__memory_bm_read", "--identifier", "verified/demo", "--project", "agents"],
  ]) assert.equal(apiRead(args), "mcp", args.join(" "));
});

test("no MCP shortcuts, implicit files, alternate scopes or mixed forms", () => {
  for (const arg of ["@file", "-", "-j", "{}", "[1]", "/tmp/x", "../file", "file:///tmp/x", "--help", "a\nb", ""]) {
    assert.equal(apiRead(["mcp__jira_search", arg]), undefined, arg);
    assert.equal(apiRead(["mcp__memory_bm_read", "--project", "agents", arg]), undefined, arg);
  }
  for (const args of [
    ["mcp__jira_update_issue", "TEST-3"], ["/tmp/mcp__jira_search", "test"], ["mcp__jira_search", "test", "--limit", "51"],
    ["mcp__jira_get_issue", "TEST-3", "--update-history"], ["mcp__jira_get_issue", "TEST-3", "--fields", "@file"],
    ["mcp__confluence_get_page", "--page-id", "https://other/page"], ["mcp__confluence_get_page", "--title", "test"],
    ["mcp__confluence_get_page", "--page-id", "1", "--title", "test", "--space-key", "TEST"],
    ["mcp__confluence_search", "test", "--limit", "2", "--limit", "2"], ["mcp__confluence_search", "test", "out.txt"],
    ["mcp__memory_bm_search", "--query", "test"], ["mcp__memory_bm_search", "--query", "test", "--project", "other"],
    ["mcp__memory_bm_read", "--project", "agents", "inbox/../test"], ["mcp__memory_bm_read", "--project", "agents", "-j", "{}"],
    ["mcp__memory_search_notes", "--project", "agents", "--query", "@file"], ["constructor", "test"],
  ]) assert.equal(apiRead(args), undefined, args.join(" "));
});
