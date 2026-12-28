/**
 * What surfaces in the hero's field of dots: pieces of a site, each a small,
 * slow halftone. A scene is a grid of cells and a function that says how big
 * each dot is at a moment in time, and whether it carries the scene's accent.
 * Every scene takes a random source, so no two showings are quite the same.
 */

/** A dot's size and accent, both 0 to 1. */
export type Dot = readonly [size: number, accent: number];

export interface Scene {
	columns: number;
	rows: number;
	dot(x: number, y: number, t: number): Dot;
}

type Random = () => number;

const NONE: Dot = [0, 0];
const TAU = Math.PI * 2;

export const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const smooth = (a: number, b: number, v: number) => {
	const t = clamp((v - a) / (b - a));
	return t * t * (3 - 2 * t);
};
const between = (random: Random, min: number, max: number) => min + random() * (max - min);
const whole = (random: Random, min: number, max: number) => Math.floor(between(random, min, max + 1));

/** A line of words as a mask: 0 is a space, 1 a letter, 2 part of an em dash. */
function prose(random: Random, width: number, dash = false): number[] {
	const line: number[] = [];
	const dashAt = dash ? whole(random, 2, 3) : -1;
	for (let word = 0; line.length < width; word++) {
		const isDash = word === dashAt;
		const length = isDash ? 4 : whole(random, 3, 8);
		if (width - line.length < 3) break;
		for (let i = 0; i < length && line.length < width; i++) line.push(isDash ? 2 : 1);
		line.push(0);
	}
	return line;
}

const letter = (mask: number | undefined, size = 0.4): Dot => (mask === 2 ? [0.9, 1] : mask === 1 ? [size, 0] : NONE);

/** A paragraph in which one line is rewritten. */
function article(random: Random): Scene {
	const columns = whole(random, 36, 40);
	const heading = prose(random, Math.round(columns * between(random, 0.5, 0.8)));
	const lines = Array.from({ length: whole(random, 4, 6) }, () => prose(random, columns));
	lines.push(prose(random, Math.round(columns * between(random, 0.3, 0.7))));
	const edited = whole(random, 1, lines.length - 2);
	const rewrite = prose(random, columns, true);
	return {
		columns,
		rows: 5 + lines.length * 3 - 2,
		dot(x, y, t) {
			if (y < 2) return letter(heading[x], 0.62);
			if (y < 5 || (y - 5) % 3) return NONE;
			const line = (y - 5) / 3;
			const [size, accent] = letter(lines[line]?.[x]);
			if (line !== edited) return [size, accent];
			const at = x / columns;
			const left = 1 - smooth(2 + at, 2.4 + at, t);
			if (left > 0) return [size * left, 0];
			const [next, dash] = letter(rewrite[x]);
			return [next * smooth(3 + at * 1.4, 3.3 + at * 1.4, t), dash];
		},
	};
}

/** Two people in one paragraph, each typing their own lines. */
function together(random: Random): Scene {
	const columns = 40;
	const lines = Array.from({ length: 6 }, (_, i) => prose(random, Math.round(columns * (i === 2 || i === 5 ? 0.55 : 1)), i === 1));
	return {
		columns,
		rows: 21,
		dot(x, y, t) {
			const second = y >= 12;
			const row = second ? y - 12 : y;
			const line = Math.round(row / 3);
			if (line > 2) return NONE;
			// Each writer starts with some lines down, then carries on at their own pace.
			const typed = (second ? 14 + Math.max(0, t - 2.2) * 21 : 34 + Math.max(0, t - 1.8) * 17) - line * columns;
			const mask = lines[line + (second ? 3 : 0)]!;
			const end = Math.min(typed, mask.length);
			const writing = typed >= 0 && typed < mask.length;
			if (writing && x === Math.floor(end) + 1 && Math.abs(row - line * 3) <= 1) return [0.5, 1];
			if (row !== line * 3 || x > end) return NONE;
			return letter(mask[x]);
		},
	};
}

/** Land, or open water, under a sun on the move. */
function horizon(random: Random): Scene {
	const columns = 40;
	const rows = whole(random, 21, 25);
	const sea = random() < 0.5;
	const sunX = columns * between(random, 0.3, 0.7);
	const radius = rows * between(random, 0.2, 0.27);
	const level = Math.round(rows * 0.66);
	const lift = between(random, 0, TAU);
	return {
		columns,
		rows,
		dot(x, y, t) {
			const sunY = level - radius * (0.1 + 1.35 * smooth(0.8, 5.5, t));
			const away = Math.hypot(x + 0.5 - sunX, y + 0.5 - sunY);
			if (sea && y >= level) {
				// The sun's light breaks into dashes on the water, wider as it nears.
				const depth = y - level;
				const drift = Math.sin(y * 2.4 + t * 1.9) * (1 + depth * 0.35);
				const path = Math.abs(x + 0.5 - sunX - drift) < radius * (0.45 + depth * 0.09) && (y + Math.floor(t * 1.2)) % 3 !== 0;
				if (path) return [0.62 - depth * 0.02, 1];
				return [0.2 + 0.2 * (0.5 + 0.5 * Math.sin(x * 0.42 + y * 1.7 - t * 1.6)), 0];
			}
			if (!sea) {
				const at = x / columns;
				const near = rows * (0.84 - 0.13 * Math.sin(at * 4.6 + lift));
				const far = rows * (0.68 - 0.08 * Math.sin(at * 6.4 + lift + 2.2));
				if (y >= near) return [0.46 + 0.32 * smooth(0, rows * 0.3, y - near), 0];
				if (y >= far) return [0.24 + 0.18 * smooth(0, rows * 0.24, y - far), 0];
			}
			if (away <= radius) return [0.76 - 0.24 * smooth(-radius, radius, y - sunY), 1];
			return [0.04 + 0.17 * (1 - smooth(radius, columns * 0.55, away)), 0];
		},
	};
}

/** Rough land masses as ellipses: longitude, latitude and their half-widths, in degrees. */
const LAND = [
	[-102, 48, 27, 15],
	[-88, 30, 14, 12],
	[-60, -14, 17, 17],
	[-67, -38, 7, 16],
	[-42, 72, 14, 9],
	[12, 50, 17, 10],
	[8, 18, 22, 15],
	[24, -8, 14, 24],
	[62, 58, 48, 13],
	[104, 40, 34, 17],
	[78, 21, 9, 12],
	[106, 14, 9, 12],
	[134, -25, 18, 10],
] as const;
const CITIES = [
	[-74, 40],
	[-0.1, 51],
	[-46, -23],
	[37, -1],
	[77, 28],
	[139, 35],
	[151, -33],
	[-122, 37],
] as const;

/** One site, many languages: a globe that turns. */
function globe(random: Random): Scene {
	const size = 31;
	const radius = size / 2;
	const start = between(random, 0, 360);
	const tilt = -0.32;
	return {
		columns: size,
		rows: size,
		dot(x, y, t) {
			const nx = (x + 0.5) / radius - 1;
			const ny = 1 - (y + 0.5) / radius;
			const flat = nx * nx + ny * ny;
			if (flat > 1) return NONE;
			const nz = Math.sqrt(1 - flat);
			const up = ny * Math.cos(tilt) - nz * Math.sin(tilt);
			const out = ny * Math.sin(tilt) + nz * Math.cos(tilt);
			const latitude = (Math.asin(clamp((up + 1) / 2) * 2 - 1) * 180) / Math.PI;
			const longitude = ((((Math.atan2(nx, out) * 180) / Math.PI + start - t * 17) % 360) + 540) % 360 - 180;
			const light = 0.5 + 0.5 * (nx * -0.45 + ny * 0.5 + nz * 0.74);
			for (const [cityX, cityY] of CITIES) {
				const wrap = ((longitude - cityX + 540) % 360) - 180;
				if (Math.hypot(wrap * Math.cos((cityY * Math.PI) / 180), latitude - cityY) < 5) return [0.8, 1];
			}
			const land = LAND.some(([a, b, w, h]) => {
				const wrap = ((longitude - a + 540) % 360) - 180;
				return (wrap / w) ** 2 + ((latitude - b) / h) ** 2 < 1;
			});
			return [land ? 0.3 + 0.4 * light : 0.05 + 0.12 * light, 0];
		},
	};
}

/** A month: days fill with posts, and one is picked up and scheduled for later. */
function calendar(random: Random): Scene {
	const shades = Array.from({ length: 35 }, () => random());
	const today = whole(random, 9, 16);
	const from = today - whole(random, 1, 3);
	const target = whole(random, 22, 32);
	return {
		columns: 40,
		rows: 27,
		dot(x, y, t) {
			if (y < 2) return x < 13 ? [0.62, 0] : NONE;
			if (y < 4) return NONE;
			if (y === 4) return x % 6 < 4 && x < 40 ? [0.2, 0] : NONE;
			const column = Math.floor(x / 6);
			const row = Math.floor((y - 7) / 4);
			// The dragged day travels in a straight line from one date to the other.
			const moved = smooth(2.6, 4.1, t);
			const left = ((from % 7) + ((target % 7) - (from % 7)) * moved) * 6;
			const top = 7 + (Math.floor(from / 7) + (Math.floor(target / 7) - Math.floor(from / 7)) * moved) * 4;
			if (x >= left - 0.5 && x < left + 3.5 && y >= top - 0.5 && y < top + 2.5) {
				const settle = t > 4.1 ? 0.25 * Math.exp(-(t - 4.1) * 5) : 0;
				return [0.72 + 0.14 * Math.sin(moved * Math.PI) + settle, 1];
			}
			if (y < 7 || x % 6 >= 4 || (y - 7) % 4 >= 3 || row > 4) return NONE;
			const day = row * 7 + column;
			const shade = shades[day]!;
			if (day === from || day > today || shade < 0.25) return [0.12, 0];
			return [(0.3 + 0.4 * shade) * smooth(0.6 + day * 0.05, 1 + day * 0.05, t) + 0.1, 0];
		},
	};
}

/** Small moving pictures for the media library. */
const MOTIFS: ((u: number, v: number, t: number) => number)[] = [
	(u, v, t) => 0.12 + 0.62 * Math.max(0, Math.sin((v + 0.14 * Math.sin(u * 5 + t)) * 9 - t * 1.4)),
	(u, v, t) => {
		const away = Math.hypot(u - 0.5, v - 0.5);
		return away > 0.44 ? 0.08 : 0.78 - 1.1 * Math.hypot(u - 0.5 - 0.2 * Math.cos(t), v - 0.5 - 0.2 * Math.sin(t));
	},
	(u, v, t) => 0.1 + 0.6 * Math.max(0, Math.sin(Math.hypot(u - 0.5, v - 0.5) * 16 - t * 2.4)),
	(u, v, t) => (v > 0.62 - 0.22 * Math.sin(u * 5 + 1 + t * 0.4) ? 0.34 + 0.44 * v : 0.09),
	(u, v, t) => 0.1 + 0.62 * clamp(Math.sin((u + v) * 7 - t * 1.6)),
	(u, v, t) => (Math.abs(v - 0.5) < 0.32 * Math.abs(Math.sin(u * 11 + t * 1.8)) ? 0.62 : 0.08),
];

/** A media library, with the selection moving from picture to picture. */
function gallery(random: Random): Scene {
	const order = MOTIFS.map((motif) => ({ motif, at: random() })).sort((a, b) => a.at - b.at);
	const first = whole(random, 0, 5);
	const path = [first, (first + 1) % 6, (first + 4) % 6, (first + 3) % 6];
	return {
		columns: 40,
		rows: 24,
		dot(x, y, t) {
			const column = Math.floor(x / 14);
			const row = Math.floor(y / 13);
			const inX = x % 14;
			const inY = y % 13;
			if (inX > 11 || inY > 10) return NONE;
			const index = row * 3 + column;
			const chosen = path[Math.floor(Math.max(0, t - 1.6) / 1.15) % path.length];
			const edge = inX === 0 || inX === 11 || inY === 0 || inY === 10;
			if (index === chosen && t > 1.6) {
				if (edge) return [0.66, 1];
			} else if (edge) return [0.16, 0];
			return [clamp(order[index]!.motif((inX - 1) / 9, (inY - 1) / 8, t)), 0];
		},
	};
}

/** Sections of a page, one of them dragged above another. */
function sections(random: Random): Scene {
	const columns = 40;
	const masks = Array.from({ length: 6 }, () => prose(random, 17));
	const motif = MOTIFS[whole(random, 0, MOTIFS.length - 1)]!;
	const heights = [11, 7, 7];
	return {
		columns,
		rows: 31,
		dot(x, y, t) {
			const swap = smooth(2.3, 3.5, t);
			// The last block rises over the middle one, which makes room below.
			const tops = [0, 13 + 9 * smooth(2.5, 3.3, t), 22 - 9 * swap];
			for (const block of [2, 1, 0]) {
				const row = Math.round(y - tops[block]!);
				if (row < 0 || row >= heights[block]!) continue;
				const held = block === 2 ? smooth(1.9, 2.3, t) * (1 - smooth(3.6, 4.2, t)) : 0;
				const edge = x === 0 || x === columns - 1 || row === 0 || row === heights[block]! - 1;
				if (edge) return [0.18 + 0.44 * held, held];
				if (block === 0) {
					if (x < 18) return [clamp(motif((x - 1) / 16, (row - 1) / 8, t)), 0];
					if (x < 21 || x > 37) return NONE;
					return row === 3 || row === 4 ? (x < 33 ? [0.58, 0] : NONE) : row === 7 ? letter(masks[0]![x - 21]) : NONE;
				}
				if (block === 1) {
					// Three columns of short text.
					const cell = (x - 3) % 12;
					if (x < 3 || x > 36 || cell > 8) return NONE;
					return row === 2 ? [0.58, 0] : row === 4 && cell < 7 ? [0.36, 0] : NONE;
				}
				if (x > 2 && x < 20 && row === 3) return letter(masks[1]![x - 3], 0.56);
				if (x > 26 && x < 37 && row > 1 && row < 5) return [0.7, 1];
				return NONE;
			}
			return NONE;
		},
	};
}

/** A ringed planet, its light going round. */
function planet(random: Random): Scene {
	const columns = 40;
	const rows = 27;
	const lean = between(random, -0.42, -0.2);
	const phase = between(random, 0, TAU);
	return {
		columns,
		rows,
		dot(x, y, t) {
			const dx = x + 0.5 - columns / 2;
			const dy = y + 0.5 - rows / 2;
			const rx = dx * Math.cos(lean) - dy * Math.sin(lean);
			const ry = dx * Math.sin(lean) + dy * Math.cos(lean);
			const ring = Math.hypot(rx / 19, ry / 4.6);
			const away = Math.hypot(dx, dy);
			const onRing = Math.abs(ring - 0.9) < 0.115;
			if (onRing && (away > 10.6 || ry > 0)) {
				const run = Math.cos(Math.atan2(ry / 4.6, rx / 19) - t * 1.5 - phase);
				return [0.34 + 0.4 * smooth(0.1, 1, run), smooth(0.2, 0.7, run)];
			}
			if (away > 9.6) return NONE;
			const angle = phase + t * 0.7;
			const nz = Math.sqrt(Math.max(0, 1 - (away / 9.6) ** 2));
			const light = (dx / 9.6) * Math.cos(angle) * 0.7 + (dy / 9.6) * -0.45 + nz * (0.45 + 0.25 * Math.sin(angle));
			const bands = 0.08 * Math.sin(ry * 1.1);
			return [clamp(0.12 + 0.66 * clamp(light) + bands), 0];
		},
	};
}

/** The mark: a rounded square around an em dash. */
function mark(): Scene {
	const size = 27;
	const half = size / 2;
	return {
		columns: size,
		rows: size,
		dot(x, y, t) {
			const dx = Math.abs(x + 0.5 - half);
			const dy = Math.abs(y + 0.5 - half);
			const corner = Math.hypot(Math.max(dx - 6.5, 0), Math.max(dy - 6.5, 0));
			const edge = Math.max(dx, dy, dx > 6.5 && dy > 6.5 ? 6.5 + corner : 0);
			if (dy < 1.6 && dx < 7) return [0.84 + 0.08 * Math.sin(t * 2.2 - dx * 0.4), 1];
			if (edge < 13.6 && edge > 11) {
				// A light runs round the frame.
				const run = Math.cos(Math.atan2(y + 0.5 - half, x + 0.5 - half) - t * 1.7);
				return [0.44 + 0.28 * smooth(0.2, 1, run), smooth(0.45, 0.95, run)];
			}
			if (edge > 13.6) return NONE;
			return [0.06 + 0.12 * Math.max(0, Math.sin(Math.hypot(dx, dy * 1.6) * 0.8 - t * 2.4)), 0];
		},
	};
}

export const SCENES: ((random: Random) => Scene)[] = [globe, article, horizon, calendar, gallery, together, planet, sections, mark];
/** The one shown to people who prefer reduced motion. */
export const STILL = horizon;
