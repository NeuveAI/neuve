/** The most the host keeps of a command's output or of the server's errors. */
export const TAIL = 1024 * 1024;

/** The last `max` characters of a stream, which is all the host keeps of output a VM can write. */
export async function tail(stream: ReadableStream, max = TAIL): Promise<string> {
	let text = "";
	for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
		text += chunk;
		if (text.length > 2 * max) text = text.slice(-max);
	}
	return text.slice(-max);
}
