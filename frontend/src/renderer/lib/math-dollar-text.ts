// Pandoc's `$…$` rule, as @pierre/words streams it, so a price like "$5 and $10" is never a formula.
import { math } from "micromark-extension-llm-math";
import type { Code, Construct, Extension, State, TokenizeContext, Tokenizer } from "micromark-util-types";

// micromark codes: EOF is null, line endings and tabs are negative.
const DOLLAR = 36;
const BACKSLASH = 92;
const SPACE = 32;

function isLineEnding(code: Code): boolean {
	return code !== null && code < -2;
}

function isSpaceOrLineEnding(code: Code): boolean {
	return code === null || code < 0 || /\s/u.test(String.fromCodePoint(code));
}

function isIndent(code: Code): boolean {
	return code === SPACE || code === -2 || code === -1;
}

function isDigit(code: Code): boolean {
	return code !== null && code >= 48 && code <= 57;
}

const tokenizeDollarText: Tokenizer = function (this: TokenizeContext, effects, ok, nok) {
	let previous: Code = DOLLAR;

	const start: State = (code) => {
		effects.enter("mathText");
		effects.enter("mathTextSequence");
		effects.consume(code);
		effects.exit("mathTextSequence");
		return afterOpen;
	};

	const afterOpen: State = (code) => {
		if (code === DOLLAR || isSpaceOrLineEnding(code)) return nok(code);
		effects.enter("mathTextData");
		return data(code);
	};

	const data: State = (code) => {
		if (code === null) return nok(code);
		if (isLineEnding(code)) {
			effects.exit("mathTextData");
			effects.enter("lineEnding");
			effects.consume(code);
			effects.exit("lineEnding");
			previous = code;
			return lineStart;
		}
		if (code === DOLLAR) {
			if (isSpaceOrLineEnding(previous)) return nok(code);
			effects.exit("mathTextData");
			effects.enter("mathTextSequence");
			effects.consume(code);
			effects.exit("mathTextSequence");
			return afterClose;
		}
		effects.consume(code);
		previous = code;
		return code === BACKSLASH ? escaped : data;
	};

	const lineStart: State = (code) => {
		if (isIndent(code)) {
			effects.enter("linePrefix");
			return linePrefix(code);
		}
		effects.enter("mathTextData");
		return data(code);
	};

	const linePrefix: State = (code) => {
		if (isIndent(code)) {
			effects.consume(code);
			return linePrefix;
		}
		effects.exit("linePrefix");
		effects.enter("mathTextData");
		return data(code);
	};

	const escaped: State = (code) => {
		if (code === DOLLAR || code === BACKSLASH) {
			effects.consume(code);
			previous = code;
			return data;
		}
		return data(code);
	};

	const afterClose: State = (code) => {
		if (isDigit(code)) return nok(code); // `$20 … $15`: this `$` starts a price.
		effects.exit("mathText");
		return ok(code);
	};

	return start;
};

function previousAllowsOpen(this: TokenizeContext, code: Code): boolean {
	const last = this.events.at(-1)?.[1].type;
	return code !== DOLLAR || last === "characterEscape" || last === "mathText";
}

const dollarMathText: Construct = {
	name: "dollarMathText",
	tokenize: tokenizeDollarText,
	previous: previousAllowsOpen,
};

export function dollarMath(): Extension {
	const extension = math({ singleDollarTextMath: false });
	const doubleDollar = extension.text![DOLLAR] as Construct;
	// micromark tries every `$` construct where any one may start; the package asserts its own rule.
	const guardedDoubleDollar: Construct = {
		...doubleDollar,
		tokenize(effects, ok, nok) {
			const after = this.previous === DOLLAR && this.events.at(-1)?.[1].type !== "characterEscape";
			return after ? nok : doubleDollar.tokenize.call(this, effects, ok, nok);
		},
	};
	extension.text![DOLLAR] = [dollarMathText, guardedDoubleDollar];
	return extension;
}
