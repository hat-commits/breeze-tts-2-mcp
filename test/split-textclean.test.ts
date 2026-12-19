import assert from "node:assert/strict";
import { splitIntoChunks } from "../src/split.ts";
import { cleanForSpeech } from "../src/textClean.ts";

// --- splitIntoChunks: sentence boundary rules ---

// Abbreviations do not end a sentence.
assert.deepEqual(
	splitIntoChunks("Dr. Smith went to Washington. He was happy.", 30),
	["Dr. Smith went to Washington.", "He was happy."],
);
// Decimals do not end a sentence (the 23-char sentence is hard-split at
// the cap, but never inside the number).
assert.deepEqual(
	splitIntoChunks("It costs 3.50 dollars. Really?", 20),
	["It costs 3.50", "dollars. Really?"],
);
assert.deepEqual(
	splitIntoChunks("It costs 3.50 dollars. Really?", 100),
	["It costs 3.50 dollars. Really?"],
);
// Dotted initialisms do not end a sentence.
assert.deepEqual(
	splitIntoChunks("Use e.g. this one. Done now.", 100),
	["Use e.g. this one. Done now."],
);
// CJK terminators end sentences (with following whitespace).
assert.deepEqual(
	splitIntoChunks("你好世界。 今天天气很好！ 我们去公园？", 100),
	["你好世界。 今天天气很好！ 我们去公园？"],
);
assert.deepEqual(
	splitIntoChunks("你好世界。 今天天气很好！ 我们去公园？", 6),
	["你好世界。", "今天天气很好！", "我们去公园？"],
);
// Terminators inside (vocal-event) tags never split.
assert.deepEqual(
	splitIntoChunks("Wait (hold on. really) now. Go.", 100),
	["Wait (hold on. really) now. Go."],
);

// --- splitIntoChunks: structural forcing ---

// Paragraph breaks always force a new chunk, even when everything fits.
assert.deepEqual(
	splitIntoChunks("Short one.\n\nTiny two.", 100),
	["Short one.", "Tiny two."],
);
// Bullet lines are their own sentences (packed greedily up to the cap).
assert.deepEqual(
	splitIntoChunks("Alpha\n- beta gamma\n- delta", 20),
	["Alpha - beta gamma", "- delta"],
);
// Numbered lines split the same way (the marker is its own sentence).
assert.deepEqual(
	splitIntoChunks("Steps\n1. First start\n2. Second go", 12),
	["Steps 1.", "First start", "2. Second go"],
);

// --- splitIntoChunks: the cap is hard ---

// A long sentence is hard-split at word boundaries; nothing exceeds the cap
// and the parts rejoin to the original sentence.
const longSentence = Array.from({ length: 30 }, (_, i) => `w${String(i + 1).padStart(2, "0")}`).join(" ");
const capped = splitIntoChunks(longSentence, 50);
assert.equal(capped.length, 3);
assert.ok(capped.every((chunk) => chunk.length <= 50), `chunks must fit the cap: ${JSON.stringify(capped)}`);
assert.equal(capped.join(" "), longSentence);

// A single word longer than the cap is emitted whole (no boundary exists).
const giant = "x".repeat(100);
assert.deepEqual(splitIntoChunks(giant, 50), [giant]);
assert.deepEqual(
	splitIntoChunks(`Hello. ${giant} end.`, 50),
	["Hello.", giant, "end."],
);

// Empty input yields no chunks.
assert.deepEqual(splitIntoChunks("   \n\n  ", 50), []);

// Short-text packing is unchanged: greedy fill with single spaces.
assert.deepEqual(
	splitIntoChunks("One. Two. Three.", 100),
	["One. Two. Three."],
);
assert.deepEqual(
	splitIntoChunks("One. Two. Three.", 9),
	["One. Two.", "Three."],
);

// --- cleanForSpeech ---

// Fenced code blocks are dropped wholesale.
const fenced = cleanForSpeech("Before.\n\n```js\nconst x = 1;\n```\n\nAfter.");
assert.ok(fenced.includes("Before.") && fenced.includes("After."), fenced);
assert.ok(!fenced.includes("const"), fenced);
// Unterminated fence leftovers are dropped too.
assert.equal(cleanForSpeech("Text ``` trailing"), "Text\n\ntrailing");

// Link labels stay, URLs go; images vanish entirely; bare URLs are removed.
assert.equal(cleanForSpeech("See [the docs](https://example.com/x) now."), "See the docs now.");
assert.equal(cleanForSpeech("Look ![alt text](img.png) here."), "Look here.");
assert.equal(cleanForSpeech("See https://example.com/page now."), "See now.");

// HTML entities decode to their characters.
assert.ok(
	cleanForSpeech("Fish &amp; chips &lt;tag&gt; &quot;q&quot; it&#39;s").includes(
		`Fish & chips <tag> "q" it's`,
	),
);

// Emphasis markers are stripped; mid-word *emphasis* works anywhere —
// including number-like text, where 2*3*4 collapses to 234 by design.
assert.equal(cleanForSpeech("**bold** move."), "bold move.");
assert.equal(cleanForSpeech("say a*b*c now"), "say abc now");
assert.equal(cleanForSpeech("Result 2*3*4 done."), "Result 234 done.");
// _emphasis_ only applies at word edges, so snake_case survives intact.
assert.equal(cleanForSpeech("The_variable_name stays."), "The_variable_name stays.");
assert.equal(cleanForSpeech("a _soft_ word"), "a soft word");

// Inline code ticks and strikethrough markers are stripped, text kept.
assert.equal(cleanForSpeech("Run `npm test` now."), "Run npm test now.");
assert.equal(cleanForSpeech("~~old~~ new"), "old new");

// Line-level markdown: headings, bullets, blockquotes.
const lines = cleanForSpeech("# Title\n- item one\n> quoted line");
assert.ok(lines.includes("Title") && !lines.includes("#"), lines);
assert.ok(lines.includes("item one") && !lines.includes("- item"), lines);
assert.ok(lines.includes("quoted line") && !lines.includes(">"), lines);

// Citation markers and footnote definitions are removed.
assert.equal(cleanForSpeech("Claim [1] holds."), "Claim holds.");
assert.ok(!cleanForSpeech("Text.\n[^1]: note text").includes("note text"));

// Emoji becomes a space (then whitespace collapses).
assert.equal(cleanForSpeech("Hello 🎉 world."), "Hello world.");

console.log("SPLIT_TEXTCLEAN_OK");
