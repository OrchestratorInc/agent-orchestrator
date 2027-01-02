import { appI18n } from "../i18n";
import { aoBridge } from "./bridge";
import { CLOUD_MAX_ATTACHMENT_BYTES } from "./cloud-offering";

export function diskFile(file?: Blob): file is File {
	return typeof File !== "undefined" && file instanceof File && Boolean(aoBridge.app.getPathForFile(file));
}

export function cloudSizeError(name: string, bytes: number, limit: number, file?: Blob): string | undefined {
	if (bytes <= limit) {
		if (bytes <= CLOUD_MAX_ATTACHMENT_BYTES || diskFile(file)) return;
		limit = CLOUD_MAX_ATTACHMENT_BYTES;
	}
	const unit = limit >= 1024 * 1024 ? 1024 * 1024 : 1;
	const formatter = new Intl.NumberFormat(appI18n.language, {
		style: "unit", unitDisplay: unit === 1 ? "long" : "short", unit: unit === 1 ? "byte" : "megabyte", maximumFractionDigits: 2,
	});
	return appI18n.t("chat.attachment.tooLarge", {
		name, size: formatter.format(Math.ceil(bytes * 100 / unit) / 100), limit: formatter.format(limit / unit),
	});
}
