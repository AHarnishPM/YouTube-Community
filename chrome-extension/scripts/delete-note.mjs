// Usage: NOTES_TOKEN=... node scripts/delete-note.mjs <videoId> <noteId>
import { callWorker, requireArgs } from "./worker-api.mjs";

const [videoId, noteId] = requireArgs("scripts/delete-note.mjs <videoId> <noteId>", 2);
await callWorker("DELETE", `/videos/${videoId}/notes/${encodeURIComponent(noteId)}`);
console.log(`Deleted ${noteId}`);
