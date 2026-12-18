/** A photo in the library, as the photos panel's grid draws it. */
export type LibraryPhoto = {
	id: string;
	/** `ph://` on iOS, which expo-image draws straight from the library. */
	uri: string;
	width: number;
	height: number;
	fileName: string;
};

/** A page of the library, newest first, and where the next one starts. */
export type LibraryPage = { photos: LibraryPhoto[]; next: string | null };

/** How much of the library the app may read. */
export type LibraryAccess = "all" | "limited" | "none";
