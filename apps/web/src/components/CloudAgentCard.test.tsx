// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CloudAgentCard } from "./CloudAgentCard";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: string }) => children,
}));

const block = {
  kind: "cloud_agent",
  agentId: "agent",
  title: "Review",
  status: "finished",
  url: "https://example.test/job",
  prUrl: "https://example.test/pull/1",
} as const;

it("keeps a PR-only card as one link without a file notice", () => {
  const template = document.createElement("template");
  template.innerHTML = renderToStaticMarkup(<CloudAgentCard block={block} />);
  const links = [...template.content.querySelectorAll("a")];
  expect(links.map((a) => a.href)).toEqual([block.prUrl]);
  expect(template.content.textContent).not.toContain("Could not");
});

it("explains uncertain ownership and exposes the job separately from the PR", () => {
  const template = document.createElement("template");
  template.innerHTML = renderToStaticMarkup(
    <CloudAgentCard block={{ ...block, artifactIssue: "unverified" }} />,
  );
  const links = [...template.content.querySelectorAll("a")];
  expect(links.map((a) => a.href)).toEqual([block.prUrl, block.url]);
  expect(links[1]?.textContent).toBe("Open job");
  expect(template.content.textContent).toContain("Could not verify which files belong to this run.");
});
