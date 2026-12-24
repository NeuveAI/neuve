import { animate, m as motion, useMotionValue } from "motion/react";
import { useEffect } from "react";

import { IconLoader } from "../../icons";

/** Spinner physics */
const SPIN_TRANSITION = {
	type: "spring" as const,
	stiffness: 108,
	damping: 19,
	mass: 0.8,
	repeat: Infinity,
};

/**
 * Continuously rotating loading icon. Drives `rotate` imperatively so an
 * AnimatePresence that suppresses initial animations can't stop the spin.
 */
export function LoadingSpinner() {
	let rotate = useMotionValue(0);

	useEffect(() => {
		let controls = animate(rotate, 360, SPIN_TRANSITION);
		return () => controls.stop();
	}, [rotate]);

	return (
		<motion.span
			className="grid place-items-center size-full"
			style={{ rotate }}
		>
			<IconLoader className="size-3.5" />
		</motion.span>
	);
}
