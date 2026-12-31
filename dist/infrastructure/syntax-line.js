// V8 sometimes reports only the unexpected token. Never expose the source excerpt.
export function syntaxLine(message, raw) {
    const line = message.match(/\(line (\d+) column \d+\)$/u)?.[1];
    if (line)
        return Number(line);
    const token = message.match(/^Unexpected token '(.)', /su)?.[1];
    if (message === "Unexpected end of JSON input")
        return raw.split(/\r\n?|\n/u).length;
    if (token &&
        raw.indexOf(token) >= 0 &&
        raw.indexOf(token) === raw.lastIndexOf(token))
        return raw.slice(0, raw.indexOf(token)).split(/\r\n?|\n/u).length;
    return undefined;
}
