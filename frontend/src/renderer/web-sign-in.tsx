import "./styles.css";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { WebSignIn } from "./components/WebSignIn";
import { appI18n, coerceLocale, loadLocaleCatalog } from "./i18n";
import { APP_LOCALES } from "../shared/ui-locale";

export async function renderWebSignIn(props: Parameters<typeof WebSignIn>[0]): Promise<void> {
	const wanted = navigator.languages.flatMap((tag) => APP_LOCALES.filter((locale) => locale === tag || locale === tag.split("-")[0]));
	const locale = coerceLocale(wanted[0]);
	await loadLocaleCatalog(locale).then(() => appI18n.changeLanguage(locale)).then(() => {
		document.documentElement.lang = locale;
	}).catch(() => undefined);
	createRoot(document.getElementById("root") as HTMLElement).render(
		<I18nextProvider i18n={appI18n}>
			<WebSignIn {...props} />
		</I18nextProvider>,
	);
}
