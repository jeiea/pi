import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { type SelectionPoint, TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const handler = {
	background: () => "\x1b[44m",
	onDrag() {},
	onSelect: () => undefined,
};

function setup(t: TestContext) {
	const terminal = new VirtualTerminal(30, 4);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	const clicks: number[] = [];
	const transcript = new ScrollView(
		new MouseRegion(new Text("previous\nalpha beta\n가\x1b[1m나\x1b[0m다\nlast", 0, 0), (event) => {
			if (event.type !== "click") return undefined;
			clicks.push(event.clickCount ?? 0);
			return { handled: true };
		}),
		{ primary: true, follow: "end" },
	);
	tui.setLayoutRoot(new VStack([{ component: transcript, basis: 3 }, new Text("prompt", 0, 0)]));
	const events: string[] = [];
	tui.addInputListener((key) => {
		events.push(key);
		return undefined;
	});
	tui.start();
	t.after(() => tui.stop());
	tui.renderNow();
	return { tui, terminal, copied, clicks, transcript, events };
}

function drag(terminal: VirtualTerminal, row = 1) {
	terminal.sendInput(`\x1b[<0;5;${row}M`);
	terminal.sendInput(`\x1b[<32;3;${row}M`);
	terminal.sendInput(`\x1b[<3;2;${row}m`);
}

it("keeps the drag background across style changes and resets", (t) => {
	const { tui, terminal } = setup(t);
	const dispose = tui.setSelectionHandler(handler);
	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<32;6;2M");
	tui.renderNow();
	assert.ok(tui.getScreenLines()[1].startsWith("\x1b[44m가\x1b[1m\x1b[44m나\x1b[0m\x1b[44m다\x1b[49m"));
	dispose();
	tui.renderNow();
	assert.ok(tui.getScreenLines()[1].startsWith("\x1b[7m가"));
});

it("hands off backward drags but not prompt selections", (t) => {
	const { tui, terminal, transcript, copied, events } = setup(t);
	const points: SelectionPoint[] = [];
	tui.setSelectionHandler({
		...handler,
		onDrag: () => events.push("drag"),
		onSelect(anchor, focus) {
			if (anchor.scrollView !== transcript) return undefined;
			events.push("select");
			points.push(anchor, focus);
			return "custom text";
		},
	});
	drag(terminal);
	terminal.sendInput("a");
	assert.equal(tui.hasActiveSelection(), false);
	drag(terminal, 4);
	assert.equal(tui.hasActiveSelection(), true);
	assert.deepEqual(events, ["drag", "select", "a", "drag"]);
	assert.deepEqual(points, [
		{ row: 1, col: 4, scrollView: transcript },
		{ row: 1, col: 1, scrollView: transcript },
	]);
	assert.deepEqual(copied, ["custom text", "romp"]);
});

it("offers words and lines before ordinary clicks without copying empty or disabled results", (t) => {
	const { tui, terminal, clicks, copied } = setup(t);
	const ends: SelectionPoint[] = [];
	tui.setSelectionHandler({
		...handler,
		onSelect(_, focus) {
			ends.push(focus);
			return ends.length === 1 ? "" : "whole line";
		},
	});
	for (let count = 1; count <= 3; count++) {
		if (count === 3) tui.setCopyOnSelect(false);
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
	}
	assert.deepEqual(clicks, [1]);
	assert.deepEqual(
		ends.map(({ col, boundary }) => [col, boundary]),
		[
			[5, true],
			[30, true],
		],
	);
	assert.deepEqual(copied, []);
	assert.equal(tui.hasActiveSelection(), false);
});

it("routes queued input including Ctrl+C to the newly focused overlay in order", async (t) => {
	const { tui, terminal, copied, events } = setup(t);
	const ready = Promise.withResolvers<string>();
	tui.setSelectionHandler({ ...handler, onSelect: () => ready.promise });
	drag(terminal);
	terminal.sendInput("\x03");
	terminal.sendInput("q");
	assert.equal(events.length, 0);
	tui.showOverlay({ render: () => ["overlay"], invalidate() {}, handleInput: (key) => events.push(`overlay:${key}`) });
	ready.resolve("overlay text");
	await terminal.flush();
	assert.deepEqual(copied, ["overlay text"]);
	assert.deepEqual(events, ["\x03", "overlay:\x03", "q", "overlay:q"]);
});

for (const failure of ["throw", "reject"]) {
	it(`reports selection errors and resumes input after a ${failure}`, async (t) => {
		const { tui, terminal, copied, events } = setup(t);
		tui.setSelectionHandler({
			...handler,
			onSelect() {
				const error = new Error("offline");
				if (failure === "throw") throw error;
				return Promise.reject(error);
			},
		});
		drag(terminal);
		terminal.sendInput("a");
		await terminal.flush();
		terminal.sendInput("b");
		assert.deepEqual(events, ["a", "b"]);
		assert.deepEqual(copied, []);
		tui.renderNow();
		assert.ok(tui.getScreenLines().some((line) => line.includes("Selection failed: offline")));
	});
}

for (const transition of ["resetTextSelection", "stop"] as const) {
	it(`discards input and pending copies on ${transition}`, async (t) => {
		const { tui, terminal, copied, events } = setup(t);
		const ready = Promise.withResolvers<string>();
		tui.setSelectionHandler({ ...handler, onSelect: () => ready.promise });
		drag(terminal);
		terminal.sendInput("old");
		tui[transition]();
		ready.resolve("old");
		await terminal.flush();
		assert.deepEqual(events, []);
		assert.deepEqual(copied, []);
	});
}

it("stops replay when the first key closes the screen", async (t) => {
	const { tui, terminal, events } = setup(t);
	tui.setSelectionHandler({ ...handler, onSelect: async () => "" });
	tui.addInputListener(() => {
		tui.stop();
		return { consume: true };
	});
	drag(terminal);
	terminal.sendInput("close");
	terminal.sendInput("discard");
	await terminal.flush();
	assert.deepEqual(events, ["close"]);
});

it("does not replay input or copy stale text into a replacement session", async (t) => {
	const { tui, terminal, copied, events } = setup(t);
	const ready = Promise.withResolvers<string>();
	const dispose = tui.setSelectionHandler({ ...handler, onSelect: () => ready.promise });
	drag(terminal);
	terminal.sendInput("old");
	tui.setSelectionHandler({ ...handler, onSelect: () => "new" });
	dispose();
	terminal.sendInput("now");
	drag(terminal);
	ready.resolve("old");
	await terminal.flush();
	assert.deepEqual(events, ["now"]);
	assert.deepEqual(copied, ["new"]);
});
