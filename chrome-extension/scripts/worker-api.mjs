// Shared by the partner scripts: calls the Worker with the NOTES_TOKEN from the environment.
import { readFileSync } from "node:fs";

const endpointsSource = readFileSync(new URL("../endpoints.js", import.meta.url), "utf8");
const workerUrl = new Function(`${endpointsSource}\nreturn WORKER_URL;`)();

export function requireArgs(usage, count) {
  const args = process.argv.slice(2);
  if (args.length < count || !process.env.NOTES_TOKEN) {
    console.error(`Usage: NOTES_TOKEN=... node ${usage}`);
    process.exit(1);
  }
  return args;
}

// Resolves to the response body, or exits with the Worker's error message.
export async function callWorker(method, path, body) {
  const res = await fetch(`${workerUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.NOTES_TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    console.error(`${method} ${path} failed: ${res.status} ${data?.error ?? ""}`);
    process.exit(1);
  }
  return data;
}
