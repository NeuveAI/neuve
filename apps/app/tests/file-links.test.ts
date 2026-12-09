import { expect, mock, test } from "bun:test";

mock.module("../src/host", () => ({ host: { channel: async () => undefined }, onOpen: () => () => {} }));
const { linkedFile } = await import("../src/timeline");

const CHANNEL = "0123456789abcdef";

// A chat's file links go to the host's file route as one encoded segment; web links stay where they point.
test("a link in a reply opens through the host only when it names a file", () => {
	expect(linkedFile("/tmp/build%20log.txt", CHANNEL, 3)).toBe(`/files/${CHANNEL}/3/${encodeURIComponent("/tmp/build log.txt")}`);
	expect(linkedFile("src/app.ts:12:4", CHANNEL, 3, "https://host.example")).toBe(
		`https://host.example/files/${CHANNEL}/3/src%2Fapp.ts`,
	);
	expect(linkedFile("/repo/a.ts#L8C2", CHANNEL, 3)).toBe(`/files/${CHANNEL}/3/${encodeURIComponent("/repo/a.ts")}`);
	expect(linkedFile("README.md:12", CHANNEL, 3)).toBe(`/files/${CHANNEL}/3/README.md`);
	expect(linkedFile("app.ts:3:4", CHANNEL, 3)).toBe(`/files/${CHANNEL}/3/app.ts`);
	expect(linkedFile("file:///tmp/out%20put.log", CHANNEL, 3)).toBe(`/files/${CHANNEL}/3/${encodeURIComponent("/tmp/out put.log")}`);
	expect(linkedFile("file://localhost/tmp/a.ts#L4", CHANNEL, 3)).toBe(`/files/${CHANNEL}/3/${encodeURIComponent("/tmp/a.ts")}`);
	for (const web of ["https://example.com/a", "mailto:a@example.com", "//example.com/a", "https://example.com:8080", "#top", "", "%E0%A4%A", "file://server/share/a.log"]) {
		expect(linkedFile(web, CHANNEL, 3)).toBeUndefined();
	}
});
