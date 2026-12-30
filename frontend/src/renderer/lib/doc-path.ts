export function isDocPath(path: string): boolean {
	return /\.doc\.html?$/i.test(path);
}
