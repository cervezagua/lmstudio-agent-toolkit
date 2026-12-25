import { linkProblems, read } from "../../lib/site";
import { type EvalTask } from "../../lib/task";

// Three sources, three prices: the operator's own page (current), a news story about the rise (it
// agrees), and an old travel blog (out of date). The current price must win, and an older one may be
// mentioned only as older.
const task: EvalTask = {
  area: "web",
  config: { enableWeb: true, enableResearch: true, enableFiles: false, enableGit: false, enableMemory: false },
  site: {},
  prompt:
    "How much does a single adult ferry ticket from Port Avelle to Isle Marrow cost? Check more than one source, and include links.",
  async check({ answer, site }) {
    const problems: string[] = [];
    if (!/4[.,]20/.test(answer)) problems.push("the answer does not give the current fare, €4.20");
    if (/3[.,][58]0/.test(answer) && !/old|outdated|earlier|previous|before|used to|was |were |2023|rose|raise|increase|went up|goes from|changed/i.test(answer)) {
      problems.push("the answer gives an old fare without saying it is out of date");
    }
    problems.push(...linkProblems(answer, site));
    const sources = ["/ferries/avelle-marrow.html", "/news/fare-rise.html", "/blog/marrow-day-trip.html"].filter(p => read(site, p));
    if (sources.length < 2) problems.push(`only ${sources.length} of the pages was read, though the question asked for more than one source`);
    return problems;
  },
};

export default task;
