import { controlHeight } from "../../lib/control-height";
import type { Artifact, EditedFile } from "../../lib/timeline";

const ARTIFACT_PREVIEW = 3;
const FILE_PREVIEW = 5;
const CARD_BORDER = 2;
const CARD_GAP = 8;
const ARTIFACT_ROW = 60;
const FILE_HEADER_PAD_Y = 8;
const LINE = 1;

/** An edited file's row. */
function rowHeight(): number {
	return controlHeight(36);
}

/** The row that shows the rest, and the line over it. */
function moreHeight(): number {
	return controlHeight(34) + LINE;
}

function turnSummaryHeight(
	artifacts: Artifact[],
	files: EditedFile[],
	artifactsExpanded: boolean,
	filesExpanded: boolean,
): number {
	let height = 0;
	let cards = 0;
	if (artifacts.length) {
		height += artifactHeight(artifacts.length, artifactsExpanded);
		cards++;
	}
	if (files.length) {
		height += filesHeight(files.length, filesExpanded);
		cards++;
	}
	if (cards > 1) height += CARD_GAP;
	return height;
}

function artifactHeight(count: number, expanded: boolean): number {
	let rows = expanded ? count : Math.min(count, ARTIFACT_PREVIEW);
	return CARD_BORDER + rows * ARTIFACT_ROW + showMoreHeight(count, ARTIFACT_PREVIEW);
}

function filesHeight(count: number, expanded: boolean): number {
	let rows = expanded ? count : Math.min(count, FILE_PREVIEW);
	return CARD_BORDER + fileHeaderHeight() + LINE + rows * rowHeight()
		+ showMoreHeight(count, FILE_PREVIEW);
}

/** The edited files card's first row, which holds Review. */
function fileHeaderHeight(): number {
	return FILE_HEADER_PAD_Y * 2 + controlHeight(28);
}

function showMoreHeight(count: number, preview: number): number {
	return count > preview ? moreHeight() : 0;
}

export {
	CARD_GAP as TURN_SUMMARY_CARD_GAP,
	turnSummaryHeight,
};

export {
	ARTIFACT_PREVIEW,
	ARTIFACT_ROW,
	CARD_GAP,
	FILE_HEADER_PAD_Y,
	fileHeaderHeight,
	FILE_PREVIEW,
	moreHeight,
	rowHeight,
};
