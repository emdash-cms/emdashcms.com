/**
 * The orange halftone sheet: the blog covers' dot language, alive. A grid of
 * dots samples a slow field and draws each sample as a dot whose size is its
 * intensity.
 *
 * Two motifs: `waves` drifts behind the hero's editor, and `dash` holds a
 * giant em dash for the page's close. A pulse sends one ring out through the
 * dots; the hero sends one each time the agent changes something.
 *
 * It draws only while on screen in a visible tab, at 30 frames a second, and
 * with reduced motion it draws one still frame.
 */

const PITCH = 12;
const LEVELS = 9;
const MAX_RADIUS = 0.46 * PITCH;
const FRAME = 1000 / 30;
const PULSE_SECONDS = 2.4;
/** How far a pulse's ring travels, in CSS pixels a second. */
const PULSE_SPEED = 620;

const LIGHT = "#ffb794";
const DEEP = "#e8480a";

interface Pulse {
	x: number;
	y: number;
	at: number;
}

export interface HalftoneHandle {
	/** Sends a ring out from a point, given in CSS pixels from the canvas's top left. */
	pulse(x: number, y: number): void;
}

const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a: number, b: number, v: number) => {
	const t = clamp((v - a) / (b - a));
	return t * t * (3 - 2 * t);
};

export function mountHalftone(canvas: HTMLCanvasElement): HalftoneHandle {
	const motif = canvas.dataset.halftone === "dash" ? "dash" : "waves";
	const ctx = canvas.getContext("2d");
	const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
	const pulses: Pulse[] = [];
	const pointer = { x: 0, y: 0, strength: 0, target: 0 };
	let width = 0;
	let height = 0;
	let visible = false;
	let frame = 0;
	let drawn = 0;
	// Start part-way in, so the first frame is already a good composition.
	let clock = 8;

	/** Signed intensity at a point: above zero draws a light dot, below zero a deep one. */
	function waves(x: number, y: number) {
		const u = x / 760;
		const v = y / 760;
		const along = u * 0.94 + v * 0.34;
		const across = -u * 0.34 + v * 0.94;
		const bend = 0.13 * Math.sin(along * 4.3 + clock * 0.16) + 0.05 * Math.sin(along * 9.1 - clock * 0.11);
		const band = Math.sin((across + bend) * 15 - clock * 0.22);
		// Swells travel along the bands, so no two stay the same weight.
		const swell = 0.62 + 0.38 * Math.sin(along * 3.1 - clock * 0.2 + across * 2);
		return band > 0 ? band ** 1.5 * swell : -((-band) ** 3) * 0.62;
	}

	function dash(x: number, y: number) {
		const halfWidth = Math.min(width * 0.36, 460);
		const halfHeight = Math.max(PITCH * 2.5, Math.min(width * 0.042, 54));
		const cy = height * 0.8;
		const dx = Math.max(Math.abs(x - width / 2) - halfWidth, 0);
		const dy = Math.max(Math.abs(y - cy) - halfHeight, 0);
		const edge = Math.hypot(dx, dy);
		if (edge <= 0) return 0.94 + 0.06 * Math.sin(x * 0.012 - clock * 0.9);
		// The glow breathes out from the dash, like ink into paper.
		// It stays short above the dash, clear of the words.
		const reach = 118 + 72 * smooth(cy - halfHeight * 2, cy + halfHeight * 2, y) + 14 * Math.sin(clock * 0.5 + x * 0.004);
		const glow = 0.6 * (1 - clamp(edge / reach)) ** 1.7;
		const ground = -0.24 * (0.5 + 0.5 * Math.sin(x * 0.009 + y * 0.013 + clock * 0.24));
		return glow > 0.06 ? glow : ground;
	}

	const field = motif === "dash" ? dash : waves;

	function draw() {
		if (!ctx || !width || !height) return;
		const ratio = Math.min(window.devicePixelRatio || 1, 2);
		if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
			canvas.width = Math.round(width * ratio);
			canvas.height = Math.round(height * ratio);
		}
		ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
		ctx.clearRect(0, 0, width, height);

		const light: number[][] = Array.from({ length: LEVELS }, () => []);
		const deep: number[][] = Array.from({ length: LEVELS }, () => []);
		// Centre the grid, so both edges cut the dots the same way.
		const columns = Math.ceil(width / PITCH) + 1;
		const rows = Math.ceil(height / PITCH) + 1;
		const left = (width - (columns - 1) * PITCH) / 2;
		const top = (height - (rows - 1) * PITCH) / 2;

		for (let row = 0; row < rows; row++) {
			const y = top + row * PITCH;
			for (let column = 0; column < columns; column++) {
				const x = left + column * PITCH;
				let value = field(x, y);
				for (const pulse of pulses) {
					const age = clock - pulse.at;
					const distance = Math.hypot(x - pulse.x, y - pulse.y) - age * PULSE_SPEED;
					const ring = Math.exp(-((distance / 54) ** 2)) * (1 - age / PULSE_SECONDS) ** 1.5;
					value += ring * 1.15;
				}
				if (pointer.strength > 0.01) {
					const near = Math.hypot(x - pointer.x, y - pointer.y);
					if (near < 170) value += pointer.strength * 0.55 * (1 - smooth(0, 170, near));
				}
				const size = Math.min(1, Math.abs(value));
				if (size < 0.09) continue;
				const level = Math.min(LEVELS - 1, Math.floor(size * LEVELS));
				(value > 0 ? light : deep)[level]!.push(x, y);
			}
		}

		for (const [levels, color] of [
			[deep, DEEP],
			[light, LIGHT],
		] as const) {
			ctx.fillStyle = color;
			levels.forEach((points, level) => {
				if (!points.length) return;
				const radius = MAX_RADIUS * ((level + 1) / LEVELS) ** 0.8;
				ctx.beginPath();
				for (let i = 0; i < points.length; i += 2) {
					ctx.moveTo(points[i]! + radius, points[i + 1]!);
					ctx.arc(points[i]!, points[i + 1]!, radius, 0, Math.PI * 2);
				}
				ctx.fill();
			});
		}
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
	}

	new ResizeObserver(() => {
		width = canvas.clientWidth;
		height = canvas.clientHeight;
		draw();
	}).observe(canvas);
	new IntersectionObserver(([entry]) => {
		visible = entry?.isIntersecting ?? false;
		sync();
	}).observe(canvas);
	document.addEventListener("visibilitychange", sync);
	motion.addEventListener("change", sync);

	// Dots swell under a mouse. Touch has no hover, so it is left alone.
	const sheet = canvas.parentElement ?? canvas;
	sheet.addEventListener("pointermove", (event) => {
		if (event.pointerType !== "mouse") return;
		const box = canvas.getBoundingClientRect();
		pointer.x = event.clientX - box.left;
		pointer.y = event.clientY - box.top;
		pointer.target = 1;
	});
	sheet.addEventListener("pointerleave", () => (pointer.target = 0));

	return {
		pulse(x, y) {
			if (motion.matches) return;
			pulses.push({ x, y, at: clock });
		},
	};
}
