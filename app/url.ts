// What the URL field's text goes to: a web address (https added where there's no scheme; http for local servers), or
// a DuckDuckGo search when it doesn't look like one (spaces, or no dot). Shared by the shell and main.
export interface FieldTarget
{
	url: string;
	search: boolean;
}

export function fieldTarget(input: string): FieldTarget | null
{
	const text = input.trim();
	if (!text)
	{
		return null;
	}

	if (!/\s/.test(text))
	{
		// A scheme: as is.
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(about|data|blob|mailto|javascript):/i.test(text))
		{
			return { url: text, search: false };
		}

		// A local server or an IP address.
		if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[\da-f:]+\])(:\d+)?([/?#].*)?$/i.test(text))
		{
			return { url: `http://${text}`, search: false };
		}

		// host.tld, with an optional port and path.
		if (/^([\w-]+\.)+[a-z][a-z0-9-]+\.?(:\d+)?([/?#].*)?$/i.test(text))
		{
			return { url: `https://${text}`, search: false };
		}
	}

	return { url: `https://duckduckgo.com/?q=${encodeURIComponent(text)}`, search: true };
}

export function originOf(url: string): string
{
	try
	{
		return new URL(url).origin;
	}

	catch
	{
		return "";
	}
}
