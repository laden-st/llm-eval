// Stands in for a program that answers questions about code. Its answers are fixed: they come from no model.
// Usage: node citation-answers.mjs good|worse -- <question>

const good = {
  "How long does a session live?": "A session ends 30 minutes after its last request [src/auth/session.ts:12-13].",
  "Where are sessions stored?": "In memory, so a restart of the server ends them [docs/sessions.md:7-8].",
  "How often is a request tried again?": "At most two more times after the first try [src/http/retry.ts:20-21].",
};

const worse = {
  ...good,
  // The same text, but the manifest says that this file has only 41 lines.
  "How often is a request tried again?": "At most two more times after the first try [src/http/retry.ts:120-121].",
};

const [version, , question] = process.argv.slice(2);
const answer = { good, worse }[version]?.[question];
if (answer === undefined) {
  console.error("Usage: node citation-answers.mjs good|worse -- <one of the questions in citation-cases.json>");
  process.exitCode = 2;
} else {
  console.log(answer);
}
