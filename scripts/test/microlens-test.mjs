// Evaluates each argument in a test instance's main process (scripts/test/microlens.sh run), with t = globalThis.microlensTest,
// awaiting promises, and prints the results. Exits 1 on the first exception.
const args = process.argv.slice(2);
const quiet = args[0] === "--quiet";
const snippets = quiet ? args.slice(1) : args;

const targets = await (await fetch("http://127.0.0.1:9229/json/list")).json();
const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
await new Promise((resolve, reject) =>
{
	ws.addEventListener("open", resolve);
	ws.addEventListener("error", reject);
});

let id = 0;
function call(method, params)
{
	return new Promise((resolve) =>
	{
		const mine = ++id;
		ws.addEventListener("message", function onMessage(message)
		{
			const data = JSON.parse(message.data);
			if (data.id === mine)
			{
				ws.removeEventListener("message", onMessage);
				resolve(data);
			}
		});
		ws.send(JSON.stringify({ id: mine, method, params }));
	});
}

for (const snippet of snippets)
{
	const expression = `(async () => { const t = globalThis.microlensTest; if (!t) throw new Error("no test hook (MICROLENS_TEST)"); return await (${snippet}); })()`;
	const reply = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
	const result = reply.result;
	if (!result || result.exceptionDetails)
	{
		const details = result?.exceptionDetails;
		console.error(`${snippet}\n  threw: ${details?.exception?.description ?? details?.text ?? JSON.stringify(reply.error)}`);
		process.exit(1);
	}

	if (!quiet)
	{
		const value = result.result.value;
		console.log(`${snippet}\n  ${value === undefined ? "ok" : typeof value === "string" ? value.replace(/\n/g, "\n  ") : JSON.stringify(value)}`);
	}
}

process.exit(0);
