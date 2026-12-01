import { createDb } from "@paperclipai/db";
import { saveQuestionRedelivery } from "../src/services/recovery/question-redelivery.js";

const ids = process.argv.slice(2);
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
if (ids.length !== 3 || !ids.every(id => uuidPattern.test(id))) {
  throw new Error("Usage: redeliver-agent-question <company-id> <issue-id> <interaction-id>");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the intended instance");

const [companyId, issueId, interactionId] = ids;
const db = createDb(process.env.DATABASE_URL);
try {
  const result = await saveQuestionRedelivery(db, { companyId, issueId, interactionId });
  console.log(JSON.stringify({
    interactionId, outcome: result.outcome,
    ...("wake" in result ? { wakeupRequestId: result.wake.id, runId: result.wake.runId, status: result.wake.status } : {}),
  }));
  if (result.outcome === "ineligible") process.exitCode = 1;
} finally {
  await db.$client.end();
}
