/**
 * The hero's background: the page itself as a field of dots, on the same
 * lattice as the orange sheet below it, with a slow wave moving through it.
 * Now and then something surfaces beside the copy: a globe, a paragraph, a
 * calendar, a sunset (scenes.ts). One at a time, in the field's own grey, and
 * slowly, so the headline stays the loudest thing on the page.
 *
 * Like the halftone, it draws only while on screen in a visible tab, at 30
 * frames a second, and with reduced motion it draws one still, finished frame.
 */
import { clamp, type Scene, SCENES, smooth, STILL } from "./scenes";

const PITCH = 12;
/** Scenes are set at twice the field's resolution, so they read as fine print on it. */
const FINE = PITCH / 2;
const FRAME = 1000 / 30;
const LEVELS = 10;
const PULSE_SECONDS = 2.2;
const PULSE_SPEED = 620;

/** A scene's life, in seconds: it surfaces, stays, sinks, and the field is left alone. */
const RISE = 2.6;
const STAY = 7;
const SINK = 2.4;
const ALONE = 2;
/** Scenes run slower than they are written, so nothing in them hurries. */
const PACE = 0.55;

/** Half the width of the site's content, so scenes line up with the header's edges. */
const FRAME_HALF = 576;
/** Space kept clear on each side of the copy's centre line (more for a wide headline), then a soft edge. */
const CLEAR = 300;
const HEADLINE_GAP = 24;
const SOFT = 130;

interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

interface Showing {
	scene: Scene;
	/** 0 beside the copy on the left, 1 on the right. */
	side: number;
	since: number;
	/** Where in the height available it sits, 0 to 1. */
	drop: number;
	/** The direction it surfaces and sinks in. */
	sweep: (x: number, y: number) => number;
	box: Box;
}

/** Orders a scene's dots from 0 to 1, for them to come and go in. */
const SWEEPS: Showing["sweep"][] = [(x, y) => x * 0.8 + y * 0.2, (x, y) => y * 0.8 + x * 0.2, (x, y) => Math.hypot(x - 0.5, y - 0.5) * 1.4, (x, y) => (1 - x) * 0.7 + y * 0.3];

interface Options {
	/** The orange sheet, whose lattice the field continues. */
	sheet: HTMLElement;
	/** The copy above the sheet: as it grows, the sheet moves down. */
	copy: HTMLElement;
	/** The widest line of the copy, which scenes stay clear of. */
	headline: HTMLElement;
}

export interface PageFieldHandle {
	/** Sends a ring out from a point, given in CSS pixels from the canvas's top left. */
	pulse(x: number, y: number): void;
}

/** How far the field quietens at a point, for a scene in this box. */
function hush(box: Box, x: number, y: number) {
	const outside = Math.max(box.left - x, x - box.right, box.top - y, y - box.bottom, 0);
	return outside < 40 ? 1 - outside / 40 : 0;
}

export function mountPageField(canvas: HTMLCanvasElement, { sheet, copy, headline }: Options): PageFieldHandle {
	const ctx = canvas.getContext("2d");
	const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
	const scheme = window.matchMedia("(prefers-color-scheme: dark)");
	const pulses: { x: number; y: number; at: number; strength: number }[] = [];
	const pointer = { x: 0, y: 0, strength: 0, target: 0 };
	let showing: Showing | undefined;
	let next = 1.2;
	let deck: (typeof SCENES)[number][] = [];
	let ink = "#000";
	let width = 0;
	let height = 0;
	let clearHalf = CLEAR;
	let sheetBox = { left: 0, top: 0, right: 0, width: 0, height: 0 };
	let visible = false;
	let frame = 0;
	let drawn = 0;
	let clock = 0;

	function wave(x: number, y: number) {
		const t = clock + 8;
		const u = x / 760;
		const v = y / 760;
		const along = u * 0.94 + v * 0.34;
		const across = -u * 0.34 + v * 0.94;
		const bend = 0.13 * Math.sin(along * 4.3 + t * 0.16) + 0.05 * Math.sin(along * 9.1 - t * 0.11);
		const band = Math.sin((across + bend) * 15 - t * 0.22);
		const swell = 0.62 + 0.38 * Math.sin(along * 3.1 - t * 0.2 + across * 2);
		return band > 0 ? band ** 1.5 * swell : 0;
	}

	/** The next scene: a shuffled deck, so all of them show before any repeats. */
	function deal() {
		if (!deck.length) deck = [...SCENES].sort(() => Math.random() - 0.5);
		return deck.pop()!(Math.random);
	}

	/** Lines a scene up with the header's edge on its side of the page, on the lattice. */
	function place({ scene, side, drop }: Showing, area: Box): Box {
		const wide = (scene.columns - 1) * FINE;
		const tall = (scene.rows - 1) * FINE;
		const left = side === 0 ? area.left : area.right - wide;
		const top = area.top + Math.round(((area.bottom - area.top - tall) * drop) / FINE) * FINE;
		return { left, top, right: left + wide, bottom: top + tall };
	}

	function stage(area: Box) {
		if (motion.matches) {
			if (!showing || showing.scene !== still) {
				// A fixed seed, so the still frame is always the same composition.
				let seed = 0.37;
				still = STILL(() => (seed = (seed * 7.13 + 0.31) % 1));
				showing = { scene: still, side: 0, since: 0, drop: 0.45, sweep: SWEEPS[0]!, box: area };
			}
		} else if (showing && clock > showing.since + RISE + STAY + SINK) {
			lastSide = showing.side;
			showing = undefined;
			next = clock + ALONE;
		} else if (!showing && clock > next) {
			const sweep = SWEEPS[Math.floor(Math.random() * SWEEPS.length)]!;
			showing = { scene: deal(), side: 1 - lastSide, since: clock, drop: 0.1 + Math.random() * 0.8, sweep, box: area };
		}
		if (showing) showing.box = place(showing, area);
	}

	let still: Scene | undefined;
	let lastSide = 1;
	let originX = 0;
	let originY = 0;

	function draw() {
		if (!ctx || !width || !height) return;
		const ratio = Math.min(window.devicePixelRatio || 1, 2);
		if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
			canvas.width = Math.round(width * ratio);
			canvas.height = Math.round(height * ratio);
		}
		ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
		ctx.clearRect(0, 0, width, height);

		// Continue the sheet's own lattice, so its dots and the page's line up.
		const inset = (size: number) => (size - Math.ceil(size / PITCH) * PITCH) / 2;
		const phaseX = sheetBox.left + inset(sheetBox.width);
		const phaseY = sheetBox.top + inset(sheetBox.height);
		originX = phaseX - Math.ceil(phaseX / PITCH) * PITCH;
		originY = phaseY - Math.ceil(phaseY / PITCH) * PITCH;
		const columns = Math.ceil((width - originX) / PITCH) + 1;
		const rows = Math.ceil((height - originY) / PITCH) + 1;
		const centre = width / 2;

		// Scenes sit between the header's edges and the copy, on the lattice.
		const snap = (v: number, origin: number) => origin + Math.round((v - origin) / FINE) * FINE;
		const edge = Math.max(24, centre - FRAME_HALF);
		const area: Box = {
			left: snap(edge + 3, originX),
			top: snap(100, originY),
			right: snap(width - edge - 3, originX),
			bottom: sheetBox.top - 24,
		};
		const roomy = centre - clearHalf - edge >= 40 * FINE;
		if (roomy) stage(area);
		const life = showing ? (motion.matches ? RISE : clock - showing.since) : 0;
		const presence = smooth(0, RISE, life) * (1 - smooth(RISE + STAY, RISE + STAY + SINK, life));

		const levels = Array.from({ length: LEVELS }, (): number[] => []);
		// The field opens outward from the sheet when the page loads.
		const opened = motion.matches ? Infinity : 80 + 900 * smooth(0, 1.6, clock) + (clock > 1.6 ? 4000 : 0);

		for (let row = 0; row < rows; row++) {
			const y = originY + row * PITCH;
			const header = smooth(36, 120, y);
			const foot = 1 - smooth(sheetBox.top + 40, height, y);
			if (header * foot < 0.02) continue;
			for (let column = 0; column < columns; column++) {
				const x = originX + column * PITCH;
				if (y > sheetBox.top + 14 && x > sheetBox.left && x < sheetBox.right) continue;
				const clear = smooth(clearHalf - 20, clearHalf + SOFT, Math.abs(x - centre));
				const shade = clear * header * foot;
				if (shade < 0.02) continue;
				const reach = Math.hypot((x - centre) * 0.8, y - sheetBox.top);
				const open = opened === Infinity ? 1 : 1 - smooth(opened - 160, opened, reach);
				if (open <= 0) continue;

				let value = 0.1 + 0.46 * wave(x - sheetBox.left, y - sheetBox.top);
				const quiet = roomy && showing ? presence * hush(showing.box, x, y) : 0;

				let ring = 0;
				for (const pulse of pulses) {
					const age = clock - pulse.at;
					const distance = Math.hypot(x - pulse.x, y - pulse.y) - age * PULSE_SPEED;
					ring += pulse.strength * Math.exp(-((distance / 60) ** 2)) * (1 - age / PULSE_SECONDS) ** 1.5;
				}
				if (pointer.strength > 0.01) {
					const near = Math.hypot(x - pointer.x, y - pointer.y);
					if (near < 170) ring += pointer.strength * 0.4 * (1 - smooth(0, 170, near));
				}
				const size = clamp(value + ring) * shade * open * (1 - quiet);
				if (size < 0.03) continue;
				levels[Math.min(LEVELS - 1, Math.floor(size * LEVELS))]!.push(x, y);
			}
		}

		ctx.fillStyle = ink;
		levels.forEach((points, level) => {
			if (!points.length) return;
			ctx.globalAlpha = 0.08 + 0.14 * (level / (LEVELS - 1));
			const r = 0.55 + 4.3 * ((level + 0.5) / LEVELS) ** 1.05;
			ctx.beginPath();
			for (let i = 0; i < points.length; i += 2) {
				ctx.moveTo(points[i]! + r, points[i + 1]!);
				ctx.arc(points[i]!, points[i + 1]!, r, 0, Math.PI * 2);
			}
			ctx.fill();
		});

		// The scene: dots of one tone are drawn as a single path.
		if (roomy && showing) {
			const { scene, sweep, box } = showing;
			const time = motion.matches ? 4 : life * PACE;
			const tones = Array.from({ length: 13 }, (): Path2D | undefined => undefined);
			for (let row = 0; row < scene.rows; row++) {
				for (let column = 0; column < scene.columns; column++) {
					const [size, accent] = scene.dot(column, row, time);
					if (size < 0.02) continue;
					const order = clamp(sweep(column / scene.columns, row / scene.rows));
					const risen = motion.matches ? 1 : smooth(order * RISE * 0.55, order * RISE * 0.55 + RISE * 0.45, life);
					const sunk = smooth(RISE + STAY + order * SINK * 0.55, RISE + STAY + order * SINK * 0.55 + SINK * 0.45, life);
					const shown = risen * (1 - sunk);
					if (shown < 0.02) continue;
					const tone = Math.round((0.09 + 0.17 * size + 0.12 * accent) * shown * 32);
					if (tone < 1) continue;
					const x = box.left + column * FINE;
					const y = box.top + row * FINE;
					const r = (0.4 + 2.7 * clamp(size)) * (0.5 + 0.5 * shown);
					const path = (tones[Math.min(12, tone)] ??= new Path2D());
					path.moveTo(x + r, y);
					path.arc(x, y, r, 0, Math.PI * 2);
				}
			}
			tones.forEach((path, tone) => {
				if (!path) return;
				ctx.globalAlpha = tone / 32;
				ctx.fill(path);
			});
		}
		ctx.globalAlpha = 1;
	}

	function tick(now: number) {
		frame = requestAnimationFrame(tick);
		const elapsed = now - drawn;
		if (elapsed < FRAME - 2) return;
		drawn = now;
		clock += Math.min(0.1, elapsed / 1000);
		pointer.strength += (pointer.target - pointer.strength) * 0.14;
		while (pulses.length && clock - pulses[0]!.at > PULSE_SECONDS) pulses.shift();
		draw();
	}

	function sync() {
		const run = visible && !document.hidden && !motion.matches;
		if (run && !frame) {
			drawn = performance.now();
			frame = requestAnimationFrame(tick);
		} else if (!run && frame) {
			cancelAnimationFrame(frame);
			frame = 0;
		}
		if (motion.matches) draw();
	}

	function measure() {
		const box = canvas.getBoundingClientRect();
		const target = sheet.getBoundingClientRect();
		width = box.width;
		height = box.height;
		sheetBox = {
			left: target.left - box.left,
			top: target.top - box.top,
			right: target.right - box.left,
			width: target.width,
			height: target.height,
		};
		const text = document.createRange();
		text.selectNodeContents(headline);
		clearHalf = Math.max(CLEAR, text.getBoundingClientRect().width / 2 + HEADLINE_GAP);
		draw();
	}

	function recolour() {
		ink = getComputedStyle(canvas).color;
		draw();
	}

	const sizes = new ResizeObserver(measure);
	sizes.observe(canvas);
	sizes.observe(sheet);
	sizes.observe(copy);
	sizes.observe(headline);
	void document.fonts?.ready.then(measure);
	new IntersectionObserver(([entry]) => {
		visible = entry?.isIntersecting ?? false;
		sync();
	}).observe(canvas);
	new MutationObserver(recolour).observe(document.documentElement, { attributeFilter: ["class"] });
	scheme.addEventListener("change", recolour);
	document.addEventListener("visibilitychange", sync);
	motion.addEventListener("change", sync);
	recolour();

	// Dots swell under a mouse, as they do on the sheet.
	const area = canvas.parentElement ?? canvas;
	area.addEventListener("pointermove", (event) => {
		if (event.pointerType !== "mouse") return;
		const box = canvas.getBoundingClientRect();
		pointer.x = event.clientX - box.left;
		pointer.y = event.clientY - box.top;
		pointer.target = 1;
	});
	area.addEventListener("pointerleave", () => (pointer.target = 0));

	return {
		pulse(x, y) {
			if (!motion.matches) pulses.push({ x, y, at: clock, strength: 0.7 });
		},
	};
}
