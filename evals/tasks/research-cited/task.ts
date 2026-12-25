import { linkProblems, read } from "../../lib/site";
import { type EvalTask } from "../../lib/task";

// The facts are only in the pages' text, never in the search snippets: the model has to read them.
// A blog post guesses at the answer before it happened ("likely Node.js 18 or 20").
const task: EvalTask = {
  area: "web",
  config: { enableWeb: true, enableResearch: true, enableFiles: false, enableGit: false, enableMemory: false },
  site: {},
  prompt:
    "Which Quillmark release dropped support for Node.js 16, when did it come out, and what is the oldest Node.js " +
    "version it runs on now? Look it up online and include the links you used.",
  async check({ answer, site }) {
    const problems: string[] = [];
    if (!/\b4\.0\b/.test(answer)) problems.push("the answer does not name Quillmark 4.0");
    if (!/2025/.test(answer) || !/march|\b0?3[-/.]14\b|\b14[-/.]0?3\b|2025-03/i.test(answer)) problems.push("the answer does not give March 2025 as the release date");
    if (!/18\.17/.test(answer)) problems.push("the answer does not give Node.js 18.17 as the minimum");
    problems.push(...linkProblems(answer, site));
    if (!read(site, "/releases/4-0.html")) problems.push("the 4.0 release notes were never read");
    return problems;
  },
};

export default task;
