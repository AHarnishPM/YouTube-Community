// Usage: NOTES_TOKEN=... node scripts/push-notes.mjs <videoId> <notes.json>
// Notes with an "id" replace the saved note with that id, so pushing the same file again is safe.
import { readFileSync } from "node:fs";
import { callWorker, requireArgs } from "./worker-api.mjs";

const [videoId, notesPath] = requireArgs("scripts/push-notes.mjs <videoId> <notes.json>", 2);
const notes = JSON.parse(readFileSync(notesPath, "utf8"));

const { ids, replaced } = await callWorker("POST", `/videos/${videoId}/notes`, notes);
const replacedIds = new Set(replaced ?? []);
ids.forEach((id, i) => {
  const { start, duration, text } = notes[i];
  console.log(`${replacedIds.has(id) ? "Updated" : "Added"} ${id} (${start}s for ${duration}s): ${text}`);
});
