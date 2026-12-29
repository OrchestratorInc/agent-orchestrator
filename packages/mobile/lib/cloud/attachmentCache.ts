export async function attachmentAccountPrefix(accountId: string) {
	const Crypto = await import("expo-crypto");
	return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, accountId);
}

export async function forgetCloudAttachments(accountId: string) {
	const { Directory, File, Paths } = await import("expo-file-system");
	const directory = new Directory(Paths.cache, "cloud-attachments");
	if (!directory.exists) return;
	const prefix = await attachmentAccountPrefix(accountId);
	for (const file of directory.list()) {
		if (file instanceof File && file.name.startsWith(prefix + "-") && !file.name.includes("-pending-")) file.delete();
	}
}
