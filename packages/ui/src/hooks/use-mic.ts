import { useEffect, useRef } from "react";

import { useLocalAtom } from "./use-local-atom";

/**
 * Manage a microphone AudioContext and AnalyserNode.
 * Returns the AnalyserNode when active, null otherwise.
 *
 * @example
 * let analyser = useMic(recording);
 * // Pass to <Waveform analyser={analyser} />
 */
function useMic(active: boolean): AnalyserNode | null {
	let [analyser, setAnalyser] = useLocalAtom<AnalyserNode | null>(() => null);
	let ctx = useRef<AudioContext | null>(null);
	let source = useRef<MediaStreamAudioSourceNode | null>(null);
	let stream = useRef<MediaStream | null>(null);

	useEffect(() => {
		if (!active) return;

		let cancelled = false;

		async function start() {
			let media = await navigator.mediaDevices.getUserMedia({ audio: true });
			if (cancelled) {
				media.getTracks().forEach(t => t.stop());
				return;
			}

			let audio = new AudioContext();
			let node = audio.createAnalyser();
			node.fftSize = 64;
			node.smoothingTimeConstant = 0.6;

			let src = audio.createMediaStreamSource(media);
			src.connect(node);

			ctx.current = audio;
			source.current = src;
			stream.current = media;

			setAnalyser(node);
		}

		start();

		return () => {
			cancelled = true;
			source.current?.disconnect();
			stream.current?.getTracks().forEach(t => t.stop());
			ctx.current?.close();
			ctx.current = null;
			source.current = null;
			stream.current = null;
			setAnalyser(null);
		};
	}, [active]);

	return analyser;
}

export { useMic };
