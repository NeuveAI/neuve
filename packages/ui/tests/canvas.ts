// The text measurer keeps the first canvas it meets, so tests that share a process share this one,
// where every character is equally wide.
Object.assign(globalThis, {
	OffscreenCanvas: class {
		getContext() {
			return { font: "", measureText: (text: string) => ({ width: text.length * 6 }) };
		}
	},
});
