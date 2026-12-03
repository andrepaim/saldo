import { ResponsiveContainer, Tooltip, Treemap, type TreemapNode } from "recharts";
import { fitText } from "./chart-text";
import { Empty } from "./components";

// One block of the map. A "row" is a category or merchant from the list below it; "uncategorized" is the money that
// still needs a category; "pooled" holds the long tail of small rows, which the list shows one by one.
type TileKind = "row" | "uncategorized" | "pooled";
type Tile = { name: string; size: number; tileKey: string; kind: TileKind; tone: number };

// The largest rows get a block each and the rest share one, so a hundred merchants do not turn into slivers.
// A pool of a single row would hide it for nothing, so that row keeps its own block.
const MOST_TILES = 14;

function tilesFor(rows: Array<{ key: string; label: string; amount: number }>, uncategorized: number) {
  // A row whose refunds outweigh its purchases has no area to draw; the list still shows it.
  const positive = rows.filter((row) => row.amount > 0).sort((a, b) => b.amount - a.amount);
  const own = positive.length > MOST_TILES + 1 ? positive.slice(0, MOST_TILES) : positive;
  const rest = positive.slice(own.length);
  const deepest = Math.max(1, ...own.map((row) => row.amount));
  // Bigger is deeper: the shade follows the square root of the amount, so the middle of the range still varies.
  const tiles: Tile[] = own.map((row) => ({ name: row.label, size: row.amount, tileKey: row.key, kind: "row", tone: Math.round(100 * Math.sqrt(row.amount / deepest)) }));
  if (uncategorized > 0) tiles.push({ name: "Uncategorized", size: uncategorized, tileKey: "Uncategorized", kind: "uncategorized", tone: 0 });
  tiles.sort((a, b) => b.size - a.size);
  // The pool goes last, so the layout places it after every named block: it is the rest, not the headline, even when large.
  if (rest.length) tiles.push({ name: `${rest.length} smaller ones`, size: rest.reduce((sum, row) => sum + row.amount, 0), tileKey: "", kind: "pooled", tone: 0 });
  return tiles;
}

const NAME_CHAR = 6.7;
function TileShape({ node, money, onPick }: { node: TreemapNode & Partial<Tile>; money: (value: number) => string; onPick: (tile: Tile) => void }) {
  const { x, y, width, height, depth, kind, name = "", size = 0, tone = 0 } = node;
  if (depth !== 1 || !kind || !(width > 0) || !(height > 0)) return <g />;
  // The regular blocks mix between two theme shades chosen so the text ink reads on both ends of the ramp.
  const fill = kind === "uncategorized" ? "var(--warn-wash)" : kind === "pooled" ? "color-mix(in oklab, var(--c7) 45%, var(--surface))"
    : `color-mix(in oklab, var(--tile-deep) ${tone}%, var(--tile-pale))`;
  return <g className={`flow-tile ${kind}`} data-key={kind === "pooled" ? undefined : node.tileKey} data-kind={kind} onClick={() => onPick(node as Tile)}>
    <rect className="flow-tile-face" x={x} y={y} width={width} height={height} fill={fill} stroke="var(--surface)" strokeWidth={2} rx={5} />
    {kind === "uncategorized" && width > 8 && height > 8 && <rect x={x + 3} y={y + 3} width={width - 6} height={height - 6} rx={3} fill="none" stroke="var(--warn)" strokeWidth={1.5} strokeDasharray="4 3" />}
    {width > 70 && height > 40 && <>
      <text x={x + 10} y={y + 21} className="flow-tile-name">{fitText(name, width - 4, NAME_CHAR)}</text>
      <text x={x + 10} y={y + 36} className="flow-tile-amount">{money(size)}</text>
    </>}
    {width > 60 && height <= 40 && height > 19 && <text x={x + 8} y={y + height / 2 + 4} className="flow-tile-name">{fitText(name, width - 2, NAME_CHAR)}</text>}
  </g>;
}

function TileTip({ active, payload, money, total }: { active?: boolean; payload?: ReadonlyArray<{ payload?: unknown }>; money: (value: number) => string; total: number }) {
  const tile = active ? payload?.[0]?.payload as Tile | undefined : undefined;
  if (!tile) return null;
  const share = total > 0 ? (tile.size / total) * 100 : 0;
  return <div className="chart-tip"><strong>{tile.name}</strong><b>{money(tile.size)}</b><span>{share.toFixed(1)}% of {money(total)}</span></div>;
}

// The breakdown as blocks sized by amount. The blocks are for the mouse; the list below the chart is the same data
// for the keyboard and screen readers, so the chart is one image with a short description instead of a crowd of buttons.
export function FlowTreemap({ rows, uncategorized, total, label, money, onOpen, onPooled }: {
  rows: Array<{ key: string; label: string; amount: number }>; uncategorized: number; total: number; label: string;
  money: (value: number) => string; onOpen: (key: string) => void; onPooled: () => void;
}) {
  const tiles = tilesFor(rows, uncategorized);
  if (!tiles.length) return <Empty small message="Nothing here adds up to more than zero. The list below has the details." />;
  const largest = tiles.filter((tile) => tile.kind !== "pooled").slice(0, 3).map((tile) => `${tile.name} ${money(tile.size)}`);
  const description = `${label}. Largest: ${largest.join(", ")}. The list below has every amount.`;
  const pick = (tile: Tile) => { if (tile.kind === "pooled") onPooled(); else onOpen(tile.tileKey); };
  return <div className="chart-map" role="img" aria-label={description}>
    <ResponsiveContainer width="100%" height="100%">
      <Treemap data={tiles} dataKey="size" nameKey="name" isAnimationActive={false} isUpdateAnimationActive={false}
        content={(node) => <TileShape node={node as TreemapNode & Partial<Tile>} money={money} onPick={pick} />}>
        <Tooltip isAnimationActive={false} content={({ active, payload }) => <TileTip active={active} payload={payload} money={money} total={total} />} />
      </Treemap>
    </ResponsiveContainer>
  </div>;
}
