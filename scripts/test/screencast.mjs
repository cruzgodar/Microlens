// Records the toolbar's frames (Chromium's screencast over the DevTools protocol on 9333) for a while, as PNGs in
// out/test/frames/, optionally running a test snippet (scripts/test/microlens.sh run) once recording starts:
//   node scripts/test/screencast.mjs <ms> ['<snippet>']
import { execFile } from "node:child_process";
import fs from "node:fs";

const ms = Number(process.argv[2] ?? 1000);
const snippet = process.argv[3];
const dir = "out/test/frames";
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

const list = await (await fetch("http://127.0.0.1:9333/json")).json();
const target = list.find((t) => t.type === "page" && t.url.includes("shell.html"));
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve) => ws.addEventListener("open", resolve));
let id = 0;
const send = (method, params = {}) => ws.send(JSON.stringify({ id: ++id, method, params }));
const start = Date.now();
let count = 0;
ws.addEventListener("message", (message) =>
{
	const data = JSON.parse(message.data);
	if (data.method === "Page.screencastFrame")
	{
		const t = String(Date.now() - start).padStart(5, "0");
		fs.writeFileSync(`${dir}/${t}.png`, Buffer.from(data.params.data, "base64"));
		count++;
		send("Page.screencastFrameAck", { sessionId: data.params.sessionId });
	}
});
send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
if (snippet)
{
	setTimeout(() => execFile("scripts/test/microlens.sh", ["run", snippet]), 150);
}

setTimeout(() =>
{
	send("Page.stopScreencast");
	console.log(`${count} frames in ${dir}`);
	process.exit(0);
}, ms);
