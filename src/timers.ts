type Work = () => void;

export interface Timers {
	setTimeout: (work: Work, ms?: number) => unknown;
	clearTimeout: (timer: unknown) => void;
	setInterval: (work: Work, ms?: number) => unknown;
	clearInterval: (timer: unknown) => void;
}

// `globalThis` is the window in Obsidian, and also works where there is no window.
let used: Timers = {
	setTimeout: (work, ms) => globalThis.setTimeout(work, ms),
	clearTimeout: (timer) =>
		globalThis.clearTimeout(timer as ReturnType<typeof globalThis.setTimeout>),
	setInterval: (work, ms) => globalThis.setInterval(work, ms),
	clearInterval: (timer) =>
		globalThis.clearInterval(timer as ReturnType<typeof globalThis.setInterval>)
};

export function useTimers(timers: Timers): void {
	used = timers;
}

export function setTimeout(work: Work, ms?: number): unknown {
	return used.setTimeout(work, ms);
}

export function clearTimeout(timer: unknown): void {
	used.clearTimeout(timer);
}

export function setInterval(work: Work, ms?: number): unknown {
	return used.setInterval(work, ms);
}

export function clearInterval(timer: unknown): void {
	used.clearInterval(timer);
}
