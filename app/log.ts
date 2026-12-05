// Logs to the terminal and to logs/run-<timestamp>.txt (~/Library/Logs/microlens/ in the packaged app).
import { app } from "electron";
import fs from "node:fs";
import path from "node:path";

const logDir = app.isPackaged ? app.getPath("logs") : path.join(__dirname, "..", "logs");

function pad(n: number, width = 2): string
{
	return String(n).padStart(width, "0");
}

const now = new Date();
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

fs.mkdirSync(logDir, { recursive: true });

export const logFilePath = path.join(logDir, `run-${stamp}.txt`);

// Synchronous writes so nothing is lost when the app exits right after logging.
const fd = fs.openSync(logFilePath, "a");

const listeners: ((line: string) => void)[] = [];

// Called with every logged line (the shell's log view).
export function onLog(listener: (line: string) => void): void
{
	listeners.push(listener);
}

export function log(message: string): void
{
	const t = new Date();
	const line = `[${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}.${pad(t.getMilliseconds(), 3)}] ${message}`;
	console.log(line);
	fs.writeSync(fd, line + "\n");
	for (const listener of listeners)
	{
		listener(line);
	}
}
