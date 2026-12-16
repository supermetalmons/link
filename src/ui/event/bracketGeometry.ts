import type { EventMatch, EventRound } from "../../connection/connectionModels";
import { parseEventMatchKey } from "@mons/shared/events";
import { getSortedMatches } from "./eventState";

export const BRACKET_MATCH_W = 72;
export const BRACKET_MATCH_H = 40;
const BRACKET_SLOT_PITCH = 88;
const BRACKET_CONNECTOR_W = 40;
const BRACKET_COMPACT_CONNECTOR_W = 18;
const BRACKET_CORNER_R = 10;

type ClassicBracketMatchPosition = {
  x: number;
  y: number;
  key: string;
  match: EventMatch;
  width: number;
  height: number;
};

type ClassicBracketConnector = {
  d: string;
  isBlocked: boolean;
  crossX: number | null;
  crossY: number | null;
};

export type ClassicBracketLayout = {
  width: number;
  height: number;
  positions: ClassicBracketMatchPosition[];
  connectors: ClassicBracketConnector[];
};

export type ThirdPlaceMatchLayout = {
  x: number;
  y: number;
  width: number;
  height: number;
  bottom: number;
  match: EventMatch;
};

type BracketMatchLayout = {
  width: number;
  height: number;
  useCompactEntry: boolean;
};

const getBracketMatchLayout = (
  roundIndex: number,
  totalRounds: number,
): BracketMatchLayout => {
  return {
    width: BRACKET_MATCH_W,
    height: BRACKET_MATCH_H,
    useCompactEntry: roundIndex < totalRounds - 1,
  };
};

const getBracketMatchTop = (
  depthIndex: number,
  matchIndex: number,
  matchHeight: number,
): number => {
  const slotSpan = BRACKET_SLOT_PITCH * Math.pow(2, depthIndex);
  return Math.round((slotSpan - matchHeight) / 2 + matchIndex * slotSpan);
};

const getBracketMatchCenterY = (
  depthIndex: number,
  matchIndex: number,
  matchHeight: number,
): number => {
  return (
    getBracketMatchTop(depthIndex, matchIndex, matchHeight) + matchHeight / 2
  );
};

const getClassicConnectorMidX = (x1: number, x2: number): number => {
  return x1 + (x2 - x1) / 2;
};

const buildClassicElbowConnectorPath = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): string => {
  const direction = x2 >= x1 ? 1 : -1;
  const mx = getClassicConnectorMidX(x1, x2);
  const dy = y2 - y1;
  if (Math.abs(dy) < 1) {
    return `M${x1},${y1}H${x2}`;
  }
  const signY = dy > 0 ? 1 : -1;
  const r = Math.min(
    BRACKET_CORNER_R,
    Math.abs(dy) / 2,
    Math.abs(mx - x1),
    Math.abs(x2 - mx),
  );
  if (r < 1) {
    return `M${x1},${y1}H${mx}V${y2}H${x2}`;
  }
  return [
    `M${x1},${y1}`,
    `H${mx - direction * r}`,
    `Q${mx},${y1} ${mx},${y1 + signY * r}`,
    `V${y2 - signY * r}`,
    `Q${mx},${y2} ${mx + direction * r},${y2}`,
    `H${x2}`,
  ].join("");
};

const buildClassicTopBottomEntryConnectorPath = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): string => {
  const direction = x2 >= x1 ? 1 : -1;
  const dy = y2 - y1;
  if (Math.abs(dy) < 1) {
    return `M${x1},${y1}H${x2}`;
  }
  const signY = dy > 0 ? 1 : -1;
  const r = Math.min(BRACKET_CORNER_R, Math.abs(dy), Math.abs(x2 - x1));
  if (r < 1) {
    return `M${x1},${y1}H${x2}V${y2}`;
  }
  return [
    `M${x1},${y1}`,
    `H${x2 - direction * r}`,
    `Q${x2},${y1} ${x2},${y1 + signY * r}`,
    `V${y2}`,
  ].join("");
};

const getClassicElbowConnectorCrossPoint = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { x: number; y: number } => {
  const dy = y2 - y1;
  if (Math.abs(dy) < 1) {
    return {
      x: getClassicConnectorMidX(x1, x2),
      y: y1,
    };
  }

  const direction = x2 >= x1 ? 1 : -1;
  const mx = getClassicConnectorMidX(x1, x2);
  const r = Math.min(
    BRACKET_CORNER_R,
    Math.abs(dy) / 2,
    Math.abs(mx - x1),
    Math.abs(x2 - mx),
  );
  const horizontalEndX = r < 1 ? mx : mx - direction * r;

  return {
    x: getClassicConnectorMidX(x1, horizontalEndX),
    y: y1,
  };
};

const getClassicTopBottomEntryConnectorCrossPoint = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { x: number; y: number } => {
  const dy = y2 - y1;
  if (Math.abs(dy) < 1) {
    return {
      x: getClassicConnectorMidX(x1, x2),
      y: y1,
    };
  }

  const direction = x2 >= x1 ? 1 : -1;
  const r = Math.min(BRACKET_CORNER_R, Math.abs(dy), Math.abs(x2 - x1));
  const horizontalEndX = r < 1 ? x2 : x2 - direction * r;

  return {
    x: getClassicConnectorMidX(x1, horizontalEndX),
    y: y1,
  };
};

export const canRenderSymmetricalBracket = (rounds: EventRound[]): boolean => {
  if (rounds.length === 0) {
    return false;
  }

  const matchCounts = rounds.map((round) => getSortedMatches(round).length);
  if (matchCounts.some((count) => count <= 0)) {
    return false;
  }

  const hasCanonicalMatchKeys = rounds.every((round) => {
    const matches = getSortedMatches(round);
    for (let i = 0; i < matches.length; i += 1) {
      const parsed = parseEventMatchKey(matches[i]!.matchKey);
      if (!parsed || parsed.roundIndex !== round.roundIndex) {
        return false;
      }
      if (parsed.matchIndex !== i) {
        return false;
      }
    }
    return true;
  });
  if (!hasCanonicalMatchKeys) {
    return false;
  }

  if (rounds.length === 1) {
    return matchCounts[0] === 1;
  }

  if (matchCounts[rounds.length - 1] !== 1) {
    return false;
  }

  for (let i = 0; i < rounds.length - 1; i += 1) {
    if (matchCounts[i] !== matchCounts[i + 1]! * 2) {
      return false;
    }
  }

  return true;
};

export const computeSymmetricalBracket = (
  rounds: EventRound[],
): ClassicBracketLayout | null => {
  if (rounds.length === 0) {
    return null;
  }

  const totalRounds = rounds.length;
  const sideRounds = totalRounds - 1;
  const roundLayouts = rounds.map((_, roundIndex) =>
    getBracketMatchLayout(roundIndex, totalRounds),
  );
  const finalLayout = roundLayouts[totalRounds - 1]!;

  if (sideRounds === 0) {
    const match = getSortedMatches(rounds[0]!)[0];
    if (!match) return null;
    return {
      width: finalLayout.width,
      height: finalLayout.height,
      positions: [
        {
          x: 0,
          y: 0,
          key: "FINAL",
          match,
          width: finalLayout.width,
          height: finalLayout.height,
        },
      ],
      connectors: [],
    };
  }

  const totalCols = 2 * sideRounds + 1;
  const columnRoundIndices = [
    ...Array.from({ length: sideRounds }, (_, roundIndex) => roundIndex),
    totalRounds - 1,
    ...Array.from(
      { length: sideRounds },
      (_, offset) => sideRounds - 1 - offset,
    ),
  ];
  const columnWidths = [
    ...roundLayouts.slice(0, sideRounds).map((layout) => layout.width),
    finalLayout.width,
    ...roundLayouts
      .slice(0, sideRounds)
      .reverse()
      .map((layout) => layout.width),
  ];
  const gapAfterColumn = Array.from(
    { length: Math.max(0, totalCols - 1) },
    (_, colIndex) => {
      const inwardColumnIndex = colIndex < sideRounds ? colIndex + 1 : colIndex;
      if (inwardColumnIndex === sideRounds) {
        return BRACKET_CONNECTOR_W;
      }
      const inwardRoundIndex = columnRoundIndices[inwardColumnIndex]!;
      return roundLayouts[inwardRoundIndex]?.useCompactEntry
        ? BRACKET_COMPACT_CONNECTOR_W
        : BRACKET_CONNECTOR_W;
    },
  );
  const columnX: number[] = [];
  let currentX = 0;
  for (let i = 0; i < totalCols; i += 1) {
    columnX.push(currentX);
    currentX += columnWidths[i]! + (gapAfterColumn[i] ?? 0);
  }
  const width =
    totalCols === 0
      ? 0
      : columnX[totalCols - 1]! + columnWidths[totalCols - 1]!;

  const positions: ClassicBracketMatchPosition[] = [];
  const connectors: ClassicBracketConnector[] = [];
  let maxBottom = 0;

  const colX = (col: number): number => columnX[col] ?? 0;
  const pushPosition = (
    x: number,
    y: number,
    key: string,
    match: EventMatch,
    layout: BracketMatchLayout,
  ): void => {
    positions.push({
      x,
      y,
      key,
      match,
      width: layout.width,
      height: layout.height,
    });
    maxBottom = Math.max(maxBottom, y + layout.height);
  };
  const pushConnector = (
    source: EventMatch | undefined,
    d: string,
    crossPoint: { x: number; y: number },
  ): void => {
    const isBlocked = source?.winnerDisqualified === true;
    connectors.push({
      d,
      isBlocked,
      crossX: isBlocked ? crossPoint.x : null,
      crossY: isBlocked ? crossPoint.y : null,
    });
  };

  const sideRoundMatches = rounds.slice(0, sideRounds).map(getSortedMatches);
  const finalX = colX(sideRounds);
  const layoutSide = (side: "L" | "R"): void => {
    const isLeft = side === "L";
    const matchesByRound = sideRoundMatches.map((matches) => {
      const split = Math.ceil(matches.length / 2);
      return isLeft ? matches.slice(0, split) : matches.slice(split);
    });

    for (const [r, matches] of matchesByRound.entries()) {
      const layout = roundLayouts[r]!;
      const column = isLeft ? r : totalCols - 1 - r;
      const x = colX(column);
      const sourceX = isLeft ? x + layout.width : x;

      for (const [m, match] of matches.entries()) {
        const y = getBracketMatchTop(r, m, layout.height);
        pushPosition(x, y, `${side}${r}_${m}`, match, layout);
      }

      if (r === sideRounds - 1) {
        const sourceY = getBracketMatchCenterY(r, 0, layout.height);
        const targetX = isLeft ? finalX : finalX + finalLayout.width;
        const targetY = getBracketMatchCenterY(r, 0, finalLayout.height);
        pushConnector(
          matches[0],
          buildClassicElbowConnectorPath(sourceX, sourceY, targetX, targetY),
          getClassicElbowConnectorCrossPoint(
            sourceX,
            sourceY,
            targetX,
            targetY,
          ),
        );
        continue;
      }

      const nextLayout = roundLayouts[r + 1]!;
      if (!nextLayout.useCompactEntry) continue;
      const nextX = colX(isLeft ? column + 1 : column - 1);
      const entryX = nextX + nextLayout.width / 2;
      const nextMatches = matchesByRound[r + 1]!;
      for (const [m, match] of matches.entries()) {
        const targetIndex = Math.floor(m / 2);
        if (targetIndex >= nextMatches.length) break;
        const sourceY = getBracketMatchCenterY(r, m, layout.height);
        const top = getBracketMatchTop(r + 1, targetIndex, nextLayout.height);
        const entryY = m % 2 === 0 ? top : top + nextLayout.height;
        pushConnector(
          match,
          buildClassicTopBottomEntryConnectorPath(
            sourceX,
            sourceY,
            entryX,
            entryY,
          ),
          getClassicTopBottomEntryConnectorCrossPoint(
            sourceX,
            sourceY,
            entryX,
            entryY,
          ),
        );
      }
    }
  };

  layoutSide("L");
  const finalMatch = getSortedMatches(rounds[sideRounds]!)[0];
  if (finalMatch) {
    const y = getBracketMatchTop(sideRounds - 1, 0, finalLayout.height);
    pushPosition(finalX, y, "FINAL", finalMatch, finalLayout);
  }
  layoutSide("R");

  return {
    width,
    height: Math.max(maxBottom, finalLayout.height),
    positions,
    connectors,
  };
};
