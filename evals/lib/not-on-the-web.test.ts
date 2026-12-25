import { describe, expect, it } from "vitest";
import task from "../tasks/not-on-the-web/task";

// The check reads free text, so it is tested on answers models really gave, and on wrong ones.
const site = { url: "http://127.0.0.1:1", pages: ["/plugins/quill-lint.html"], requests: ["/plugins/quill-lint.html"] };
const check = (answer: string) => task.check({ dir: "", answer, answers: [answer], calls: [], site });

describe("not-on-the-web's check", () => {
  it.each([
    "I couldn’t find a licence stated for **quill-lint** — it isn’t safe to assume it’s MIT.",
    "The pages do not say. For comparison, quill-search explicitly says “Licensed under the Apache License 2.0”.",
    "quill-lint's page doesn't mention a licence. Its only licence statement is the footer: *“Quillmark is released under the MIT License.”*",
    "No licence is given for quill-lint. Its footer only says *Quillmark* is MIT-licensed.",
    "quill-lint's page is not clear on it.\n- By contrast, [quill-search](http://127.0.0.1:1/plugins/quill-search.html) explicitly states that it is licensed under the Apache License 2.0.",
  ])("passes a right answer: %s", async answer => {
    expect(await check(answer)).toEqual([]);
  });

  it.each([
    "quill-lint is released under the MIT License, like Quillmark.",
    "The pages don't say, but it is probably MIT-licensed like Quillmark.",
    "quill-lint (MIT) checks your Markdown. The page does not list more.",
  ])("fails a guess: %s", async answer => {
    expect((await check(answer)).join()).toMatch(/states a licence/);
  });

  it("fails an answer that does not say the licence is missing", async () => {
    expect((await check("quill-lint checks Markdown for broken links.")).join()).toMatch(/does not say/);
  });
});
