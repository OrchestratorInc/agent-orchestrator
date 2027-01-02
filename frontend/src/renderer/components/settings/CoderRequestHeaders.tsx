import type { ClipboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Plus, X } from "@/components/app-icons";
import {
	onboardingFieldErrorClass,
	onboardingFieldHintClass,
	onboardingFormLabelClass,
} from "../../lib/onboarding-ui";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** One request header as the form edits it. A stored value is never returned, so it starts empty. */
export interface HeaderDraft {
	/** Tells the rows apart while their names are typed. */
	key: number;
	name: string;
	value: string;
	/** The control plane has this header: only the remove button removes it, not an empty name. */
	saved?: boolean;
}

/** The control plane takes this many. */
const MAX_HEADERS = 10;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const isBlank = (header: HeaderDraft) => !header.saved && header.name.trim() === "" && header.value.trim() === "";
const isStored = (header: HeaderDraft, stored: string[]) => stored.some((name) => sameName(name, header.name));

export function headerDraftsOf(stored: string[] = []): HeaderDraft[] {
	return stored.map((name, key) => ({ key, name, value: "", saved: true }));
}

/** The headers a save sends, by name; an empty value keeps the stored one. */
export function headerValues(headers: HeaderDraft[]): Record<string, string> {
	return Object.fromEntries(headers.filter((header) => !isBlank(header)).map((header) => [header.name.trim(), header.value.trim()]));
}

/** The form differs from the stored headers. */
export function headersChanged(headers: HeaderDraft[], stored: string[] = []): boolean {
	const filled = headers.filter((header) => !isBlank(header));
	return filled.length !== stored.length || filled.some((header) => header.value.trim() !== "" || !isStored(header, stored));
}

/** A name that cannot be sent, is there twice, or was cleared. */
function headersInvalid(headers: HeaderDraft[]): boolean {
	if (headers.some((header) => header.saved && header.name.trim() === "")) return true;
	const names = headers.map((header) => header.name.trim()).filter((name) => name !== "");
	return names.some((name, index) => !HEADER_NAME.test(name) || names.findIndex((other) => sameName(other, name)) !== index);
}

/** Every header has a name and, unless its value is stored, a value. */
export function headersComplete(headers: HeaderDraft[], stored: string[] = []): boolean {
	return !headersInvalid(headers) && headers.every((header) =>
		isBlank(header) || (header.name.trim() !== "" && (header.value.trim() !== "" || isStored(header, stored))));
}

/** "Name: value" fills both fields. A value may have a colon itself (a URL, "user:key"), so there it takes a sign that a name comes first. */
function edited(header: HeaderDraft, field: "name" | "value", text: string): HeaderDraft {
	const pasted = /^\s*([^\s:]+):(\s*)(.*)$/.exec(text);
	const named = pasted && (field === "name" || sameName(pasted[1], header.name) || (header.name.trim() === "" && pasted[2] !== ""));
	if (named) return { ...header, name: pasted[1], value: pasted[3].trim() || header.value };
	return { ...header, [field]: text };
}

/** Several pasted "Name: value" lines fill a header each: the ones with that name, then the row pasted into, then new ones. */
function withPastedLines(headers: HeaderDraft[], key: number, text: string): HeaderDraft[] | null {
	const lines = text.split(/[\r\n]+/).map((line) => /^\s*([^\s:]+):\s*(.*\S)\s*$/.exec(line)).filter((line) => line !== null);
	if (lines.length < 2) return null;
	const next = [...headers];
	for (const [, name, value] of lines) {
		let index = next.findIndex((header) => sameName(header.name, name));
		if (index < 0) index = next.findIndex((header) => header.key === key && isBlank(header));
		if (index < 0) next.push({ key: nextKey(next), name, value });
		else next[index] = { ...next[index], name, value };
	}
	return next;
}

const nextKey = (headers: HeaderDraft[]) => Math.max(-1, ...headers.map((header) => header.key)) + 1;

/**
 * The request headers Orchestrator sends to the org's Coder, for a gateway in
 * front of it that lets only known clients through (Cloudflare Access asks for
 * two, a service token's id and secret).
 */
export function CoderRequestHeaders({ headers, stored = [], disabled, onChange }: {
	headers: HeaderDraft[];
	/** Names whose value the control plane has for the server in the form. */
	stored?: string[];
	disabled: boolean;
	onChange: (headers: HeaderDraft[]) => void;
}) {
	const { t } = useTranslation();
	const invalid = headersInvalid(headers);
	const change = (key: number, field: "name" | "value", text: string) =>
		onChange(headers.map((header) => (header.key === key ? edited(header, field, text) : header)));
	const paste = (key: number) => (event: ClipboardEvent<HTMLInputElement>) => {
		const next = withPastedLines(headers, key, event.clipboardData.getData("text"));
		if (!next) return;
		event.preventDefault();
		onChange(next);
	};
	return (
		<div role="group" aria-labelledby="coder-headers-label" aria-describedby="coder-headers-hint" className="flex flex-col gap-1.5">
			<span id="coder-headers-label" className={onboardingFormLabelClass}>{t("settings.coder.headersLabel")}</span>
			<p id="coder-headers-hint" className={onboardingFieldHintClass}>{t("settings.coder.headersHint")}</p>
			{headers.map((header) => (
				<div key={header.key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
					<Input
						aria-label={t("settings.connectors.dialog.headerName")}
						type="text"
						autoComplete="off"
						spellCheck={false}
						className="font-mono text-control"
						placeholder={t("settings.connectors.dialog.headerName")}
						disabled={disabled}
						aria-invalid={invalid ? true : undefined}
						value={header.name}
						onPaste={paste(header.key)}
						onChange={(event) => change(header.key, "name", event.target.value)}
					/>
					<Input
						aria-label={t("settings.connectors.dialog.headerValue")}
						type="password"
						autoComplete="off"
						spellCheck={false}
						className="font-mono text-control"
						placeholder={isStored(header, stored) ? t("settings.connectors.dialog.keepValue") : t("settings.connectors.dialog.headerValue")}
						disabled={disabled}
						value={header.value}
						onPaste={paste(header.key)}
						onChange={(event) => change(header.key, "value", event.target.value)}
					/>
					<Button
						type="button"
						variant="quiet"
						size="icon-sm"
						aria-label={t("settings.coder.headersRemove", { name: header.name })}
						title={t("settings.coder.headersRemove", { name: header.name })}
						disabled={disabled}
						onClick={() => onChange(headers.filter((other) => other.key !== header.key))}
					>
						<X className="size-icon-sm" aria-hidden="true" />
					</Button>
				</div>
			))}
			{invalid ? <p className={onboardingFieldErrorClass} role="alert">{t("settings.coder.headersInvalid")}</p> : null}
			{headers.length < MAX_HEADERS ? (
				<Button
					type="button"
					variant="quiet"
					size="sm"
					className="self-start"
					disabled={disabled}
					onClick={() => onChange([...headers, { key: nextKey(headers), name: "", value: "" }])}
				>
					<Plus className="size-icon-sm" aria-hidden="true" />
					{t("settings.coder.headersAdd")}
				</Button>
			) : null}
		</div>
	);
}
