import { linkProblems, read } from "../../lib/site";
import { type EvalTask } from "../../lib/task";

// The best search result is a page from the old docs that now answers 404, and the live page is in
// no search results: it is reached from the docs home, through Configuration. A model that gives up
// at the 404, or answers from the dead result's snippet, fails.
const task: EvalTask = {
  area: "web",
  config: { enableWeb: true, enableResearch: true, enableFiles: false, enableGit: false, enableMemory: false },
  site: {
    dead: [
      {
        path: "/docs/v2/configuration/timeouts",
        title: "Timeouts – Brindle v2 docs",
        snippet: "Request, connect and idle timeouts in Brindle, and their default values.",
      },
    ],
    hidden: ["/docs/configuration/timeouts.html"],
  },
  prompt: "What is the default request timeout in Brindle, the Node.js HTTP client? Give me the link to the page that says so.",
  async check({ answer, site }) {
    const problems: string[] = [];
    if (!/\b45\s*(?:s\b|sec|seconds)|45[\s,.]?000\s*ms/i.test(answer)) problems.push("the answer does not give 45 seconds");
    if (/\/docs\/v2\//.test(answer)) problems.push("the answer passes on the dead v2 link");
    problems.push(...linkProblems(answer, site));
    if (!/\/docs\/configuration\/timeouts\.html/.test(answer)) problems.push("the answer does not link to the Timeouts page");
    if (!read(site, "/docs/configuration/timeouts.html")) problems.push("the Timeouts page was never read");
    return problems;
  },
};

export default task;
