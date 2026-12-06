// Whether the headset is connected to WiVRn's server, read from the server over WiVRn's own D-Bus bus (the one its
// dashboard uses, at $TMPDIR/wivrn/dbus-<pid>). Unlike an OpenXR instance, asking doesn't make Microlens a WiVRn client.
// A minimal D-Bus client: EXTERNAL auth, Hello, then Properties.Get of io.github.wivrn.Server.HeadsetConnected.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const busDir = path.join(os.tmpdir(), "wivrn");

// D-Bus message writer (little-endian).
class Writer
{
	bytes: number[] = [];

	align(n: number): void
	{
		while (this.bytes.length % n !== 0)
		{
			this.bytes.push(0);
		}
	}

	byte(value: number): void
	{
		this.bytes.push(value & 0xff);
	}

	uint32(value: number): void
	{
		this.align(4);
		this.bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
	}

	setUint32(offset: number, value: number): void
	{
		this.bytes[offset] = value & 0xff;
		this.bytes[offset + 1] = (value >>> 8) & 0xff;
		this.bytes[offset + 2] = (value >>> 16) & 0xff;
		this.bytes[offset + 3] = (value >>> 24) & 0xff;
	}

	string(value: string): void
	{
		const encoded = Buffer.from(value, "utf8");
		this.uint32(encoded.length);
		this.bytes.push(...encoded, 0);
	}

	signature(value: string): void
	{
		this.byte(value.length);
		this.bytes.push(...Buffer.from(value, "ascii"), 0);
	}
}

interface Call
{
	destination: string;
	path: string;
	interface: string;
	member: string;
	// "s" arguments only.
	args?: string[];
}

function encodeCall(call: Call, serial: number): Buffer
{
	const body = new Writer();
	for (const arg of call.args ?? [])
	{
		body.string(arg);
	}

	const header = new Writer();
	header.byte("l".charCodeAt(0));
	header.byte(1); // method call
	header.byte(0);
	header.byte(1); // protocol version
	header.uint32(body.bytes.length);
	header.uint32(serial);
	const lengthAt = header.bytes.length;
	header.uint32(0);
	const fieldsStart = header.bytes.length;
	const field = (code: number, sig: string, write: () => void) =>
	{
		header.align(8);
		header.byte(code);
		header.signature(sig);
		write();
	};
	field(1, "o", () => header.string(call.path));
	field(2, "s", () => header.string(call.interface));
	field(3, "s", () => header.string(call.member));
	field(6, "s", () => header.string(call.destination));
	if (call.args?.length)
	{
		field(8, "g", () => header.signature("s".repeat(call.args!.length)));
	}

	header.setUint32(lengthAt, header.bytes.length - fieldsStart);
	header.align(8);
	return Buffer.from([...header.bytes, ...body.bytes]);
}

interface Reply
{
	type: number; // 2 return, 3 error, 4 signal
	replySerial: number;
	errorName: string;
	body: Buffer;
	signature: string;
}

// One whole message from the front of the buffer, or undefined if it hasn't all arrived.
function decodeMessage(data: Buffer): { reply: Reply; length: number } | undefined
{
	if (data.length < 16)
	{
		return undefined;
	}

	if (data[0] !== "l".charCodeAt(0))
	{
		throw new Error("big-endian D-Bus messages aren't supported");
	}

	const bodyLength = data.readUInt32LE(4);
	const fieldsLength = data.readUInt32LE(12);
	const headerLength = Math.ceil((16 + fieldsLength) / 8) * 8;
	if (data.length < headerLength + bodyLength)
	{
		return undefined;
	}

	const reply: Reply = { type: data[1], replySerial: 0, errorName: "", body: data.subarray(headerLength, headerLength + bodyLength), signature: "" };
	let at = 16;
	const align = (n: number) =>
	{
		at = Math.ceil(at / n) * n;
	};
	const readSignature = () =>
	{
		const length = data[at];
		const value = data.toString("ascii", at + 1, at + 1 + length);
		at += length + 2;
		return value;
	};
	const readString = () =>
	{
		align(4);
		const length = data.readUInt32LE(at);
		const value = data.toString("utf8", at + 4, at + 4 + length);
		at += 4 + length + 1;
		return value;
	};
	while (at < 16 + fieldsLength)
	{
		align(8);
		const code = data[at++];
		const sig = readSignature();
		if (sig === "u")
		{
			align(4);
			const value = data.readUInt32LE(at);
			at += 4;
			if (code === 5)
			{
				reply.replySerial = value;
			}
		}

		else if (sig === "g")
		{
			const value = readSignature();
			if (code === 8)
			{
				reply.signature = value;
			}
		}

		else
		{
			const value = readString();
			if (code === 4)
			{
				reply.errorName = value;
			}
		}
	}

	return { reply, length: headerLength + bodyLength };
}

class Connection
{
	private socket: net.Socket;
	private serial = 0;
	private buffer = Buffer.alloc(0);
	private authenticated = false;
	private pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
	private onAuth: { resolve: () => void; reject: (error: Error) => void } | undefined;
	closed = false;

	constructor(socketPath: string)
	{
		this.socket = net.createConnection(socketPath);
		this.socket.on("data", (chunk) => this.receive(chunk));
		this.socket.on("error", () => this.close());
		this.socket.on("close", () => this.close());
	}

	async open(): Promise<void>
	{
		// A bus that never answers is given up on after a second, as calls are.
		const timer = setTimeout(() => this.close(), 1000);
		try
		{
			await new Promise<void>((resolve, reject) =>
			{
				this.onAuth = { resolve, reject };
				const uid = Buffer.from(String(process.getuid?.() ?? 0), "ascii").toString("hex");
				this.socket.write(Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${uid}\r\n`, "ascii")]));
			});
		}

		finally
		{
			clearTimeout(timer);
		}

		await this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "Hello" });
	}

	call(call: Call): Promise<Reply>
	{
		if (this.closed)
		{
			return Promise.reject(new Error("closed"));
		}

		const serial = ++this.serial;
		return new Promise<Reply>((resolve, reject) =>
		{
			const timer = setTimeout(() =>
			{
				this.pending.delete(serial);
				reject(new Error(`${call.member} timed out`));
			}, 1000);
			this.pending.set(serial, {
				resolve: (reply) =>
				{
					clearTimeout(timer);
					resolve(reply);
				},
				reject: (error) =>
				{
					clearTimeout(timer);
					reject(error);
				},
			});
			this.socket.write(encodeCall(call, serial));
		});
	}

	close(): void
	{
		if (this.closed)
		{
			return;
		}

		this.closed = true;
		this.socket.destroy();
		this.onAuth?.reject(new Error("closed"));
		for (const waiter of this.pending.values())
		{
			waiter.reject(new Error("closed"));
		}

		this.pending.clear();
	}

	private receive(chunk: Buffer): void
	{
		this.buffer = Buffer.concat([this.buffer, chunk]);
		if (!this.authenticated)
		{
			const end = this.buffer.indexOf("\r\n");
			if (end < 0)
			{
				return;
			}

			const line = this.buffer.toString("ascii", 0, end);
			this.buffer = this.buffer.subarray(end + 2);
			if (!line.startsWith("OK "))
			{
				this.onAuth?.reject(new Error(`D-Bus auth failed: ${line}`));
				this.close();
				return;
			}

			this.authenticated = true;
			this.socket.write("BEGIN\r\n");
			this.onAuth?.resolve();
			this.onAuth = undefined;
		}

		try
		{
			for (let message = decodeMessage(this.buffer); message; message = decodeMessage(this.buffer))
			{
				this.buffer = this.buffer.subarray(message.length);
				const waiter = this.pending.get(message.reply.replySerial);
				if (waiter && (message.reply.type === 2 || message.reply.type === 3))
				{
					this.pending.delete(message.reply.replySerial);
					waiter.resolve(message.reply);
				}
			}
		}

		catch
		{
			this.close();
		}
	}
}

// The newest bus socket (WiVRn starts a new bus, named for its process, each time it's opened).
function findBus(): string | undefined
{
	try
	{
		return fs.readdirSync(busDir)
			.filter((name) => /^dbus-\d+$/.test(name))
			.map((name) => path.join(busDir, name))
			.map((file) => ({ file, time: fs.statSync(file).mtimeMs }))
			.sort((a, b) => b.time - a.time)[0]?.file;
	}

	catch
	{
		return undefined;
	}
}

// The open connection, and the one being opened (callers meanwhile wait for it rather than opening their own).
let connection: Connection | undefined;
let connectionBus = "";
let opening: { bus: string; ready: Promise<Connection> } | undefined;

function connect(bus: string): Promise<Connection>
{
	if (connection && !connection.closed && connectionBus === bus)
	{
		return Promise.resolve(connection);
	}

	if (opening?.bus === bus)
	{
		return opening.ready;
	}

	connection?.close();
	connection = undefined;
	const next = new Connection(bus);
	const attempt = {
		bus,
		ready: next.open()
			.then(() =>
			{
				// Dropped meanwhile (closeStatus, or a newer bus): closed, so its callers get an error.
				if (opening === attempt)
				{
					connection = next;
					connectionBus = bus;
				}

				else
				{
					next.close();
				}

				return next;
			})
			.catch((error: unknown) =>
			{
				next.close();
				throw error;
			})
			.finally(() =>
			{
				if (opening === attempt)
				{
					opening = undefined;
				}
			}),
	};
	opening = attempt;
	return attempt.ready;
}

// false when WiVRn isn't running (no bus, or no server on it); undefined only for an answer this doesn't understand
// (WiVRn has changed its interface).
export async function headsetConnected(): Promise<boolean | undefined>
{
	const bus = findBus();
	if (!bus)
	{
		closeStatus();
		return false;
	}

	try
	{
		const reply = await (await connect(bus)).call({
			destination: "io.github.wivrn.Server",
			path: "/io/github/wivrn/Server",
			interface: "org.freedesktop.DBus.Properties",
			member: "Get",
			args: ["io.github.wivrn.Server", "HeadsetConnected"],
		});
		// An error: the server isn't on the bus (it's exiting or restarting).
		if (reply.type !== 2)
		{
			return reply.errorName === "org.freedesktop.DBus.Error.ServiceUnknown" || reply.errorName === "org.freedesktop.DBus.Error.NameHasNoOwner" ? false : undefined;
		}

		// A variant holding a boolean: signature "b", then the value at the next 4-byte boundary.
		if (reply.body.length < 8 || reply.body.toString("ascii", 1, 2) !== "b")
		{
			return undefined;
		}

		return reply.body.readUInt32LE(4) !== 0;
	}

	catch
	{
		// A bus left behind by a WiVRn that has quit.
		closeStatus();
		return false;
	}
}

export function closeStatus(): void
{
	connection?.close();
	connection = undefined;
	opening = undefined;
}
